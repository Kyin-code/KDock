//! USB 诊断（免驱）：枚举 USB 设备 + 读 Hub 端口 / 设备描述符 / 配置 / 接口 / 端点。
//!
//! 走的是 Windows 自带的两套 API：
//!   - SetupAPI：列出所有 USB 设备（友好名、VID/PID、驱动服务、位置、问题码）
//!   - Hub IOCTL：打开根 Hub，逐端口拿连接状态、速度、设备描述符、配置描述符
//!
//! **不装任何驱动、不挂钩子**：这里只做"设备视图"；原始传输由 USBPcap 模块负责。

use serde_json::{json, Value};

use windows_sys::Win32::Devices::DeviceAndDriverInstallation::*;
use windows_sys::Win32::Devices::Usb::*;
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Storage::FileSystem::*;
use windows_sys::Win32::System::IO::DeviceIoControl;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe fn reg_string(h: HDEVINFO, info: &SP_DEVINFO_DATA, prop: u32) -> Option<String> {
    let mut ty = 0u32;
    let mut buf = [0u16; 512];
    let mut need = 0u32;
    let ok = SetupDiGetDeviceRegistryPropertyW(
        h,
        info,
        prop,
        &mut ty,
        buf.as_mut_ptr() as *mut u8,
        (buf.len() * 2) as u32,
        &mut need,
    );
    if ok == 0 {
        return None;
    }
    let n = if need > 0 {
        ((need as usize) / 2).min(buf.len())
    } else {
        0
    };
    let s = String::from_utf16_lossy(&buf[..n])
        .trim_end_matches('\0')
        .trim()
        .to_string();
    if s.is_empty() { None } else { Some(s) }
}

unsafe fn instance_id(h: HDEVINFO, info: &SP_DEVINFO_DATA) -> Option<String> {
    let mut buf = [0u16; 512];
    let mut need = 0u32;
    let ok = SetupDiGetDeviceInstanceIdW(
        h,
        info,
        buf.as_mut_ptr(),
        buf.len() as u32,
        &mut need,
    );
    if ok == 0 {
        return None;
    }
    let n = ((need as usize).saturating_sub(1)).min(buf.len());
    let s = String::from_utf16_lossy(&buf[..n]).trim().to_string();
    if s.is_empty() { None } else { Some(s) }
}

/// `USB\VID_0925&PID_3881\...` → (0925, 3881)
fn vid_pid(instance: &str) -> (Option<String>, Option<String>) {
    let up = instance.to_uppercase();
    let get = |tag: &str| -> Option<String> {
        let i = up.find(tag)? + tag.len();
        let v: String = up[i..].chars().take_while(|c| c.is_ascii_hexdigit()).collect();
        if v.len() == 4 { Some(v) } else { None }
    };
    (get("VID_"), get("PID_"))
}

/// 扁平设备列表（SetupAPI）：不打开设备，所以普通权限也能跑
fn list_devices() -> Vec<Value> {
    let mut out = Vec::new();
    unsafe {
        let h = SetupDiGetClassDevsW(std::ptr::null(), wide("USB").as_ptr(), std::ptr::null_mut(), DIGCF_PRESENT | DIGCF_ALLCLASSES);
        if h == -1isize {
            return out;
        }
        let mut info: SP_DEVINFO_DATA = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<SP_DEVINFO_DATA>() as u32;
        let mut i = 0u32;
        while SetupDiEnumDeviceInfo(h, i, &mut info) != 0 {
            i += 1;
            let id = match instance_id(h, &info) { Some(v) => v, None => continue };
            let (vid, pid) = vid_pid(&id);
            let name = reg_string(h, &info, SPDRP_FRIENDLYNAME)
                .or_else(|| reg_string(h, &info, SPDRP_DEVICEDESC))
                .unwrap_or_default();
            let class = reg_string(h, &info, SPDRP_CLASS).unwrap_or_default();
            let service = reg_string(h, &info, SPDRP_SERVICE).unwrap_or_default();
            let driver_inf = reg_string(h, &info, SPDRP_DRIVER).unwrap_or_default();
            let location = reg_string(h, &info, SPDRP_LOCATION_INFORMATION).unwrap_or_default();
            let manufacturer = reg_string(h, &info, SPDRP_MFG).unwrap_or_default();
            // 问题码：22=已停用、28=没有驱动、10=无法启动、43=驱动故障…
            let mut node_status = 0u32;
            let mut problem = 0u32;
            let cr = CM_Get_DevNode_Status(&mut node_status, &mut problem, info.DevInst, 0);
            let problem = if cr == 0 { problem } else { 0 };
            out.push(json!({
                "instance": id,
                "name": name,
                "vid": vid,
                "pid": pid,
                "class": class,
                "service": service,
                "driverInf": driver_inf,
                "location": location,
                "manufacturer": manufacturer,
                "problem": problem,
            }));
        }
        SetupDiDestroyDeviceInfoList(h);
    }
    out
}

/// WCH-Link / WCH-LinkE 的实际调试接口状态。
///
/// WCH 复合设备的 MI_00 是调试口，MI_01 是串口。只看
/// `pnputil /enum-drivers` 只能判断驱动包是否进过 DriverStore，
/// 不能判断当前设备有没有成功绑定；板载 WCH-Link 会出现
/// “INF 已注册但 MI_00 仍是 CM_PROB_FAILED_INSTALL”的情况。
pub fn wch_link_status() -> Value {
    wch_link_status_from_devices(&list_devices())
}

fn wch_link_status_from_devices(devices: &[Value]) -> Value {
    let is_wch = |d: &Value| {
        d["vid"].as_str().unwrap_or("") == "1A86"
            && matches!(d["pid"].as_str().unwrap_or(""), "8010" | "8012")
    };
    let is_debug_interface = |d: &Value| {
        let instance = d["instance"].as_str().unwrap_or("").to_ascii_uppercase();
        let name = d["name"].as_str().unwrap_or("").to_ascii_lowercase();
        is_wch(d) && (instance.contains("&MI_00") || name.contains("wch-link"))
    };
    let interfaces: Vec<&Value> = devices
        .iter()
        .filter(|d| is_debug_interface(d))
        .collect();
    if interfaces.is_empty() {
        if let Some(parent) = devices.iter().find(|d| {
            is_wch(d)
                && !d["instance"]
                    .as_str()
                    .unwrap_or("")
                    .to_ascii_uppercase()
                    .contains("&MI_")
        }) {
            return json!({
                "present": true,
                "ready": false,
                "state": "interface-missing",
                "problem": null,
                "name": parent["name"].as_str().unwrap_or("WCH USB composite device"),
                "instance": parent["instance"].as_str().unwrap_or(""),
                "class": parent["class"].as_str().unwrap_or(""),
                "service": parent["service"].as_str().unwrap_or(""),
                "driverInf": "",
                "manufacturer": parent["manufacturer"].as_str().unwrap_or(""),
                "port": null,
                "count": 0,
                "interfaces": [],
                "detail": "检测到 WCH 复合设备，但 MI_00 调试接口没有枚举出来",
            });
        }
        return json!({
            "present": false,
            "ready": false,
            "state": "not-detected",
            "problem": null,
            "name": "",
            "instance": "",
            "class": "",
            "service": "",
            "driverInf": "",
            "manufacturer": "",
            "port": null,
            "count": 0,
            "interfaces": [],
            "detail": "未检测到 WCH-Link / WCH-LinkE 调试接口",
        });
    }

    let ports = crate::list_ports().unwrap_or_default();
    let mut rows = Vec::with_capacity(interfaces.len());
    for interface in interfaces {
        let problem = interface["problem"].as_u64().unwrap_or(0) as u32;
        let name = interface["name"]
            .as_str()
            .unwrap_or("WCH-Link")
            .to_string();
        let instance = interface["instance"].as_str().unwrap_or("").to_string();
        let class = interface["class"].as_str().unwrap_or("").to_string();
        let service = interface["service"].as_str().unwrap_or("").to_string();
        let driver_inf = interface["driverInf"].as_str().unwrap_or("").to_string();
        let manufacturer = interface["manufacturer"].as_str().unwrap_or("").to_string();
        let vid = interface["vid"].as_str().unwrap_or("?");
        let pid = interface["pid"].as_str().unwrap_or("?");
        let want_vid = u16::from_str_radix(vid, 16).ok();
        let want_pid = u16::from_str_radix(pid, 16).ok();
        let port = ports
            .iter()
            .find(|p| {
                want_vid.is_some()
                    && want_pid.is_some()
                    && p.vid == want_vid
                    && p.pid == want_pid
            })
            .map(|p| p.port_name.clone());

        // WCH 官方 INF 把 PID_8010 绑定到 WCHLink_A64 内核驱动，把
        // PID_8012（CMSIS-DAP）绑定到 WinUSB，但两者都属于 WCH 类，
        // 且 Manufacturer 为 wch.cn。不能只看服务名，更不能看友好名：
        // KDock 以前生成的通用 WinUSB 同样会把设备命名为 “WCH-Link”。
        let manufacturer_lc = manufacturer.to_ascii_lowercase();
        let vendor_manufacturer = manufacturer_lc == "wch.cn"
            || manufacturer_lc == "wch"
            || manufacturer_lc.contains("qinheng");
        let vendor_class = class.eq_ignore_ascii_case("WCH");
        let vendor_service = service.to_ascii_lowercase().starts_with("wchlink");
        let official_wch = vendor_class
            && (vendor_manufacturer
                || vendor_service
                || (pid.eq_ignore_ascii_case("8012")
                    && service.eq_ignore_ascii_case("WINUSB")));
        let generic_winusb = (!official_wch
            && service.eq_ignore_ascii_case("WINUSB"))
            || manufacturer_lc.contains("kdock");
        let ready = problem == 0 && official_wch;
        let driver_state = if ready {
            "ready"
        } else if problem != 0 {
            "driver-error"
        } else if generic_winusb {
            "generic-winusb"
        } else {
            "driver-unknown"
        };

        let mut detail = format!("{name} · {vid}:{pid}");
        if !manufacturer.is_empty() {
            detail.push_str(&format!(" · {manufacturer}"));
        }
        if !driver_inf.is_empty() {
            detail.push_str(&format!(" · {driver_inf}"));
        }
        if !service.is_empty() {
            detail.push_str(&format!(" · {service}"));
        }
        if let Some(p) = port.as_ref() {
            detail.push_str(&format!(" · {p}"));
        }
        if problem != 0 {
            detail.push_str(&format!(" · Problem {problem}"));
        } else if generic_winusb {
            detail.push_str(" · 通用 WinUSB（非 WCH 官方驱动）");
        }

        rows.push(json!({
            "ready": ready,
            "state": driver_state,
            "problem": problem,
            "name": name,
            "instance": instance,
            "vid": vid,
            "pid": pid,
            "class": class,
            "service": service,
            "driverInf": driver_inf,
            "manufacturer": manufacturer,
            "port": port,
            "detail": detail,
        }));
    }

    let ready = rows.iter().all(|r| r["ready"].as_bool().unwrap_or(false));
    let state = if ready {
        "ready"
    } else if rows
        .iter()
        .any(|r| r["state"].as_str() == Some("driver-error"))
    {
        "driver-error"
    } else if rows
        .iter()
        .any(|r| r["state"].as_str() == Some("generic-winusb"))
    {
        "generic-winusb"
    } else {
        "driver-unknown"
    };
    let join_unique = |key: &str| {
        let mut values: Vec<String> = Vec::new();
        for row in &rows {
            if let Some(value) = row[key].as_str().filter(|v| !v.is_empty()) {
                if !values.iter().any(|v| v == value) {
                    values.push(value.to_string());
                }
            }
        }
        values.join(" + ")
    };
    let problems: Vec<u64> = rows
        .iter()
        .filter_map(|r| r["problem"].as_u64().filter(|p| *p != 0))
        .collect();
    let detail = rows
        .iter()
        .filter_map(|r| r["detail"].as_str())
        .collect::<Vec<_>>()
        .join("；");
    json!({
        "present": true,
        "ready": ready,
        "state": state,
        "problem": problems.first().copied(),
        "name": join_unique("name"),
        "instance": rows.first().and_then(|r| r["instance"].as_str()).unwrap_or(""),
        "class": join_unique("class"),
        "service": join_unique("service"),
        "manufacturer": join_unique("manufacturer"),
        "port": rows.iter().find_map(|r| r["port"].as_str()),
        "count": rows.len(),
        "interfaces": rows,
        "detail": detail,
    })
}

/// 给环境配置用的轻量设备探测：只在设备已正常启动（problem == 0）时返回摘要。
/// `marker` 可以匹配 Instance ID 或友好名，例如 "Infineon DAS JDS" 或
/// "VID_058B&PID_0043"。找到板载 DAS 时，把对应的 COM 口也一起带出来。
pub fn matching_device_detail(marker: &str) -> Option<String> {
    let needle = marker.trim().to_ascii_lowercase();
    if needle.is_empty() {
        return None;
    }
    let devices = list_devices();
    let is_match = |d: &Value| {
        let instance = d["instance"].as_str().unwrap_or("").to_ascii_lowercase();
        let name = d["name"].as_str().unwrap_or("").to_ascii_lowercase();
        d["problem"].as_u64().unwrap_or(0) == 0
            && (instance.contains(&needle) || name.contains(&needle))
    };
    // 复合设备会有多个 &MI_xx 子接口；优先取父设备，才能拿到真实序列号/产品名。
    let dev = devices
        .iter()
        .find(|d| is_match(d) && !d["instance"].as_str().unwrap_or("").contains("&MI_"))
        .or_else(|| devices.iter().find(|d| is_match(d)))?;
    let mut name = dev["name"].as_str().unwrap_or("Infineon DAS JDS").to_string();
    let vid = dev["vid"].as_str().unwrap_or("?");
    let pid = dev["pid"].as_str().unwrap_or("?");
    let name_lower = name.to_ascii_lowercase();
    let mut serial = String::new();

    // USB 描述符里只写 "J-Link driver"，真正型号在 Commander 的 ShowEmuList 里。
    // 这一步只做只读查询，不会 connect 到目标芯片。
    if name_lower.contains("j-link") || name_lower.contains("jlink") {
        if let Some(exe) = crate::find_jlink_exe() {
            let script = std::env::temp_dir().join("kdock_jlink_showemulist.jlink");
            if std::fs::write(&script, "ShowEmuList\nexit\n").is_ok() {
                let mut cmd = std::process::Command::new(exe);
                cmd.args(["-NoGui", "1", "-CommandFile"])
                    .arg(&script);
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x0800_0000);
                }
                if let Ok(o) = cmd.output() {
                    let text = format!(
                        "{}\n{}",
                        String::from_utf8_lossy(&o.stdout),
                        String::from_utf8_lossy(&o.stderr)
                    );
                    if let Some(v) = text
                        .split("ProductName:")
                        .nth(1)
                        .and_then(|s| s.lines().next())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        name = v.to_string();
                    }
                    if let Some(v) = text
                        .split("Serial number:")
                        .nth(1)
                        .and_then(|s| s.lines().next())
                        .map(|s| s.split(',').next().unwrap_or("").trim())
                        .filter(|s| !s.is_empty())
                    {
                        serial = v.to_string();
                    }
                }
            }
        }
    }

    let mut out = format!("{name} · {vid}:{pid}");
    if !serial.is_empty() {
        out.push_str(&format!(" · SN {serial}"));
    }
    if let Ok(ports) = crate::list_ports() {
        let vid_num = u16::from_str_radix(vid, 16).ok();
        let pid_num = u16::from_str_radix(pid, 16).ok();
        if let Some(p) = ports.iter().find(|p| {
            let text = format!(
                "{} {}",
                p.friendly.as_deref().unwrap_or(""),
                p.description.as_deref().unwrap_or("")
            )
            .to_ascii_lowercase();
            (name_lower.contains("infineon das")
                && name_lower.contains("jds")
                && text.contains("infineon das")
                && text.contains("jds"))
                || ((name_lower.contains("j-link") || name_lower.contains("jlink"))
                    && (text.contains("j-link") || text.contains("jlink")))
                || (vid_num.is_some()
                    && pid_num.is_some()
                    && p.vid == vid_num
                    && p.pid == pid_num)
        }) {
            out.push_str(&format!(" · {}", p.port_name));
        }
    }
    Some(out)
}

fn pyocd_probe_line(line: &str) -> Option<(String, String)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') || line.starts_with('-') {
        return None;
    }
    let idx_end = line.find(char::is_whitespace)?;
    let idx = &line[..idx_end];
    if !idx.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let rest = line[idx_end..].trim();
    let cols: Vec<&str> = if rest.contains("   ") {
        rest.split("   ")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect()
    } else {
        rest.split_whitespace().collect()
    };
    if cols.len() < 2 {
        return None;
    }
    let product = cols[0].to_string();
    let unique_id = cols[1].to_string();
    let low = product.to_ascii_lowercase();
    if low.contains("j-link")
        || low.contains("jlink")
        || low.contains("st-link")
        || low.contains("stlink")
    {
        return None;
    }
    Some((product, unique_id))
}

/// 通过 pyOCD 枚举任意厂商的 CMSIS-DAP / DAPLink 探针。
/// 只读枚举，不会连接目标；探针有没有 CDC 串口不是必需条件。
pub fn cmsis_dap_detail() -> Option<String> {
    let extra = "%USERPROFILE%\\AppData\\Roaming\\Python\\Python39\\Scripts;%APPDATA%\\Python\\Python39\\Scripts";
    let mut rows = Vec::new();
    if let Some(exe) = crate::env_setup::find_tool("pyocd.exe", extra) {
        let mut cmd = std::process::Command::new(exe);
        cmd.args(["list", "-p", "--no-header"]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        if let Ok(o) = cmd.output() {
            let text = format!(
                "{}\n{}",
                String::from_utf8_lossy(&o.stdout),
                String::from_utf8_lossy(&o.stderr)
            );
            for line in text.lines() {
                if let Some((product, uid)) = pyocd_probe_line(line) {
                    let mut row = format!("{product} · {uid}");
                    if let Ok(ports) = crate::list_ports() {
                        if let Some(p) = ports.iter().find(|p| {
                            p.serial_number.as_deref() == Some(uid.as_str())
                                || p.friendly.as_deref().unwrap_or("").contains(&uid)
                                || p.description.as_deref().unwrap_or("").contains(&uid)
                        }) {
                            row.push_str(&format!(" · {}", p.port_name));
                        }
                    }
                    rows.push(row);
                }
            }
        }
    }

    // pyOCD 不可用时，仍尽量从 HID/描述符里认出明确写着 CMSIS-DAP/DAPLink 的探针。
    if rows.is_empty() {
        for d in list_devices() {
            let name = d["name"].as_str().unwrap_or("");
            let low = name.to_ascii_lowercase();
            if d["problem"].as_u64().unwrap_or(0) == 0
                && (low.contains("cmsis-dap") || low.contains("daplink"))
            {
                rows.push(format!("{name} · {}:{}", d["vid"].as_str().unwrap_or("?"), d["pid"].as_str().unwrap_or("?")));
            }
        }
    }
    if rows.is_empty() {
        None
    } else {
        Some(rows.join("; "))
    }
}

#[tauri::command]
pub fn cmsis_probe_detail() -> Option<String> {
    cmsis_dap_detail()
}

#[cfg(test)]
mod tests {
    use super::{
        build_elevated_dump_ps, hub_device_path, pyocd_probe_line, wch_link_status_from_devices,
    };
    use serde_json::json;

    #[test]
    fn hub_device_path_adds_win32_prefix_for_nested_hubs() {
        assert_eq!(
            hub_device_path("USB#VID_1A40&PID_0101#5&1234#{f18a0e88-c30c-11d0-8815-00a0c906bed8}"),
            r"\\.\USB#VID_1A40&PID_0101#5&1234#{f18a0e88-c30c-11d0-8815-00a0c906bed8}"
        );
        assert_eq!(
            hub_device_path(r"\\.\USB#ROOT_HUB30#4&1"),
            r"\\.\USB#ROOT_HUB30#4&1"
        );
        assert_eq!(
            hub_device_path(r"\\?\USB#ROOT_HUB30#4&1"),
            r"\\?\USB#ROOT_HUB30#4&1"
        );
    }

    #[test]
    fn elevated_dump_ps_quotes_spaces_and_escapes_single_quotes() {
        let exe = std::path::Path::new(r"C:\Program Files\O'Reilly\kdock.exe");
        let out = std::path::Path::new(r"C:\Users\John Doe\AppData\Local\Temp\kdock-usb-1.json");
        let ps = build_elevated_dump_ps(exe, out);
        assert!(ps.contains(r"-FilePath 'C:\Program Files\O''Reilly\kdock.exe'"));
        assert!(ps.contains(r#"-ArgumentList '--usb-dump','"C:\Users\John Doe\AppData\Local\Temp\kdock-usb-1.json"'"#));
        assert!(!ps.contains(r#"'\"C:\Users"#), "PowerShell single quotes treat \\ literally and would break CommandLineToArgvW: {ps}");
    }

    #[test]
    fn pyocd_probe_table_is_parsed_without_vendor_hardcoding() {
        let vendor_dap = "0   Example Vendor CMSIS-DAP   EXAMPLE-0001   n/a";
        assert_eq!(
            pyocd_probe_line(vendor_dap),
            Some(("Example Vendor CMSIS-DAP".into(), "EXAMPLE-0001".into()))
        );
        let daplink = "1   DAPLink CMSIS-DAP   ABC12345   n/a";
        assert_eq!(
            pyocd_probe_line(daplink),
            Some(("DAPLink CMSIS-DAP".into(), "ABC12345".into()))
        );
        let jlink = "2   J-Link-OB-RA4M2-Full   1120000018   n/a";
        assert_eq!(pyocd_probe_line(jlink), None);
    }

    #[test]
    fn wch_status_requires_a_healthy_debug_interface() {
        let healthy = json!([{
            "instance": "USB\\VID_1A86&PID_8010&MI_00\\7&1&0&0000",
            "name": "WCH-LinkRV",
            "vid": "1A86",
            "pid": "8010",
            "class": "WCH",
            "service": "WCHLink_A64",
            "manufacturer": "wch.cn",
            "problem": 0
        }]);
        let got = wch_link_status_from_devices(healthy.as_array().unwrap());
        assert_eq!(got["present"], json!(true));
        assert_eq!(got["ready"], json!(true));
        assert_eq!(got["state"], json!("ready"));

        let failed = json!([{
            "instance": "USB\\VID_1A86&PID_8010&MI_00\\7&1&0&0000",
            "name": "WCH-Link",
            "vid": "1A86",
            "pid": "8010",
            "class": "",
            "service": "",
            "problem": 28
        }]);
        let got = wch_link_status_from_devices(failed.as_array().unwrap());
        assert_eq!(got["present"], json!(true));
        assert_eq!(got["ready"], json!(false));
        assert_eq!(got["state"], json!("driver-error"));

        let absent = wch_link_status_from_devices(&[]);
        assert_eq!(absent["state"], json!("not-detected"));
    }

    #[test]
    fn wch_status_rejects_kdock_generic_winusb_even_when_named_wch_link() {
        let generic = json!([{
            "instance": "USB\\VID_1A86&PID_8010&MI_00\\7&1&0&0000",
            "name": "WCH-Link",
            "vid": "1A86",
            "pid": "8010",
            "class": "USBDevice",
            "service": "WINUSB",
            "manufacturer": "KDock",
            "problem": 0
        }]);
        let got = wch_link_status_from_devices(generic.as_array().unwrap());
        assert_eq!(got["present"], json!(true));
        assert_eq!(got["ready"], json!(false));
        assert_eq!(got["state"], json!("generic-winusb"));
        assert_eq!(got["interfaces"][0]["state"], json!("generic-winusb"));
        assert!(got["detail"]
            .as_str()
            .unwrap_or("")
            .contains("非 WCH 官方驱动"));
    }

    #[test]
    fn wch_status_accepts_official_cmsis_dap_winusb_driver() {
        let dap = json!([{
            "instance": "USB\\VID_1A86&PID_8012&MI_00\\7&1&0&0000",
            "name": "WCH CMSIS-DAP",
            "vid": "1A86",
            "pid": "8012",
            "class": "WCH",
            "service": "WinUSB",
            "manufacturer": "wch.cn",
            "problem": 0
        }]);
        let got = wch_link_status_from_devices(dap.as_array().unwrap());
        assert_eq!(got["ready"], json!(true));
        assert_eq!(got["state"], json!("ready"));
        assert_eq!(got["interfaces"][0]["pid"], json!("8012"));
    }

    #[test]
    fn wch_status_reports_both_rv_and_dap_interfaces() {
        let both = json!([
            {
                "instance": "USB\\VID_1A86&PID_8010&MI_00\\7&1&0&0000",
                "name": "WCH-LinkRV",
                "vid": "1A86",
                "pid": "8010",
                "class": "WCH",
                "service": "WCHLink_A64",
                "manufacturer": "wch.cn",
                "problem": 0
            },
            {
                "instance": "USB\\VID_1A86&PID_8012&MI_00\\7&2&0&0000",
                "name": "WCH CMSIS-DAP",
                "vid": "1A86",
                "pid": "8012",
                "class": "WCH",
                "service": "WinUSB",
                "manufacturer": "wch.cn",
                "problem": 0
            }
        ]);
        let got = wch_link_status_from_devices(both.as_array().unwrap());
        assert_eq!(got["ready"], json!(true));
        assert_eq!(got["count"], json!(2));
        assert!(got["name"].as_str().unwrap_or("").contains("WCH-LinkRV"));
        assert!(got["name"].as_str().unwrap_or("").contains("WCH CMSIS-DAP"));
    }

    #[test]
    fn wch_status_is_not_ready_if_only_one_interface_uses_generic_winusb() {
        let mixed = json!([
            {
                "instance": "USB\\VID_1A86&PID_8010&MI_00\\7&1&0&0000",
                "name": "WCH-LinkRV",
                "vid": "1A86",
                "pid": "8010",
                "class": "WCH",
                "service": "WCHLink_A64",
                "manufacturer": "wch.cn",
                "problem": 0
            },
            {
                "instance": "USB\\VID_1A86&PID_8012&MI_00\\7&2&0&0000",
                "name": "WCH CMSIS-DAP",
                "vid": "1A86",
                "pid": "8012",
                "class": "USBDevice",
                "service": "WINUSB",
                "manufacturer": "KDock",
                "problem": 0
            }
        ]);
        let got = wch_link_status_from_devices(mixed.as_array().unwrap());
        assert_eq!(got["ready"], json!(false));
        assert_eq!(got["state"], json!("generic-winusb"));
    }

    #[test]
    fn wch_status_ignores_the_companion_serial_interface() {
        let serial_only = json!([{
            "instance": "USB\\VID_1A86&PID_8010&MI_01\\7&1&0&0001",
            "name": "USB 串行设备 (COM3)",
            "vid": "1A86",
            "pid": "8010",
            "class": "Ports",
            "service": "usbser",
            "problem": 0
        }]);
        let got = wch_link_status_from_devices(serial_only.as_array().unwrap());
        assert_eq!(got["state"], json!("not-detected"));
    }

    #[test]
    fn wch_status_reports_a_composite_without_mi00() {
        let parent_only = json!([{
            "instance": "USB\\VID_1A86&PID_8010\\SERIAL",
            "name": "USB Composite Device",
            "vid": "1A86",
            "pid": "8010",
            "class": "USB",
            "service": "usbccgp",
            "problem": 0
        }]);
        let got = wch_link_status_from_devices(parent_only.as_array().unwrap());
        assert_eq!(got["present"], json!(true));
        assert_eq!(got["ready"], json!(false));
        assert_eq!(got["state"], json!("interface-missing"));
    }
}

/// 系统里的串口（COM），带 USB VID/PID / 序列号 / 厂商 / 产品名
fn serial_ports() -> Vec<Value> {
    match serialport::available_ports() {
        Ok(list) => list
            .into_iter()
            .map(|p| {
                let mut v = json!({ "port": p.port_name, "type": "unknown" });
                match p.port_type {
                    serialport::SerialPortType::UsbPort(info) => {
                        v["type"] = json!("usb");
                        v["vid"] = json!(format!("{:04X}", info.vid));
                        v["pid"] = json!(format!("{:04X}", info.pid));
                        v["serial"] = json!(info.serial_number);
                        v["manufacturer"] = json!(info.manufacturer);
                        v["product"] = json!(info.product);
                    }
                    serialport::SerialPortType::PciPort => v["type"] = json!("pci"),
                    serialport::SerialPortType::BluetoothPort => v["type"] = json!("bluetooth"),
                    serialport::SerialPortType::Unknown => {}
                }
                v
            })
            .collect(),
        Err(_) => Vec::new(),
    }
}

unsafe fn hub_interface_paths() -> Vec<(String, String)> {
    // (instance_id, device_interface_path)
    let mut out = Vec::new();
    let h = SetupDiGetClassDevsW(
        &GUID_DEVINTERFACE_USB_HUB,
        std::ptr::null(),
        std::ptr::null_mut(),
        DIGCF_PRESENT | DIGCF_DEVICEINTERFACE,
    );
    if h == -1isize {
        return out;
    }
    let mut iface: SP_DEVICE_INTERFACE_DATA = std::mem::zeroed();
    iface.cbSize = std::mem::size_of::<SP_DEVICE_INTERFACE_DATA>() as u32;
    let mut i = 0u32;
    while SetupDiEnumDeviceInterfaces(h, std::ptr::null(), &GUID_DEVINTERFACE_USB_HUB, i, &mut iface) != 0 {
        i += 1;
        let mut need = 0u32;
        SetupDiGetDeviceInterfaceDetailW(h, &iface, std::ptr::null_mut(), 0, &mut need, std::ptr::null_mut());
        if need == 0 { continue; }
        let mut buf = vec![0u8; need as usize];
        let detail = buf.as_mut_ptr() as *mut SP_DEVICE_INTERFACE_DETAIL_DATA_W;
        (*detail).cbSize = std::mem::size_of::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>() as u32;
        let mut devinfo: SP_DEVINFO_DATA = std::mem::zeroed();
        devinfo.cbSize = std::mem::size_of::<SP_DEVINFO_DATA>() as u32;
        if SetupDiGetDeviceInterfaceDetailW(h, &iface, detail, need, &mut need, &mut devinfo) == 0 {
            continue;
        }
        // DevicePath 在结构体里只声明了 1 个 wchar，真实字符串跟在后面：
        // cbSize(4) + 对齐（64 位再 4 字节）之后就是路径起点，长度以 need 为准。
        // 实测：64 位下 cbSize 要填 8，但 DevicePath 的字符串仍从偏移 4 开始（后面 4 字节是填充）
        let off = 4usize;
        let p = buf.as_ptr().add(off) as *const u16;
        let max = need as usize;
        let mut len = 0usize;
        while off + (len + 1) * 2 <= max && *p.add(len) != 0 { len += 1; }
        let units: Vec<u16> = (0..len).map(|i| *p.add(i)).collect();
        let path = String::from_utf16_lossy(&units);
        let inst = instance_id(h, &devinfo).unwrap_or_default();
        out.push((inst, path));
    }
    SetupDiDestroyDeviceInfoList(h);
    out
}

fn speed_name(s: u8) -> &'static str {
    match s {
        0 => "Low (1.5 Mbit/s)",
        1 => "Full (12 Mbit/s)",
        2 => "High (480 Mbit/s)",
        3 => "Super (5+ Gbit/s)",
        _ => "?",
    }
}

unsafe fn read_config_descriptor(hub: HANDLE, port: u32) -> Option<Value> {
    const CFG: u8 = 2;
    let mut buf = vec![0u8; 4096];
    let req = buf.as_mut_ptr() as *mut USB_DESCRIPTOR_REQUEST;
    (*req).ConnectionIndex = port;
    (*req).SetupPacket.bmRequest = 0x80;
    (*req).SetupPacket.bRequest = 0x06; // GET_DESCRIPTOR
    (*req).SetupPacket.wValue = (CFG as u16) << 8;
    (*req).SetupPacket.wIndex = 0;
    let data_off = std::mem::size_of::<USB_DESCRIPTOR_REQUEST>() - 1;
    // OutputBufferLength 必须 >= data_off + wLength，否则 usbhub 驱动直接拒绝该 IOCTL
    (*req).SetupPacket.wLength = (buf.len() - data_off) as u16;
    let mut ret = 0u32;
    let ok = DeviceIoControl(
        hub,
        IOCTL_USB_GET_DESCRIPTOR_FROM_NODE_CONNECTION,
        req as *const _,
        buf.len() as u32,
        req as *mut _,
        buf.len() as u32,
        &mut ret,
        std::ptr::null_mut(),
    );
    if ok == 0 || ret as usize <= data_off + 8 {
        return None;
    }
    let data = &buf[data_off..ret as usize];
    if data.len() < 9 || data[1] != CFG {
        return None;
    }
    let total = u16::from_le_bytes([data[2], data[3]]) as usize;
    let total = total.min(data.len());
    let mut ifaces = Vec::new();
    let mut i = data[0] as usize; // bLength
    let mut cur: Option<(u8, u8, u8, Vec<Value>)> = None;
    while i + 2 <= total {
        let blen = data[i] as usize;
        if blen < 2 || i + blen > total { break; }
        let dtype = data[i + 1];
        match dtype {
            4 if blen >= 6 => { // interface
                if let Some((n, alt, cls, eps)) = cur.take() {
                    ifaces.push(json!({ "number": n, "alt": alt, "class": cls, "endpoints": eps }));
                }
                cur = Some((data[i + 2], data[i + 3], data[i + 5], Vec::new()));
            }
            5 if blen >= 7 => { // endpoint
                if let Some((_, _, _, eps)) = cur.as_mut() {
                    let addr = data[i + 2];
                    let attr = data[i + 3];
                    let mps = u16::from_le_bytes([data[i + 4], data[i + 5]]);
                    let interval = data[i + 6];
                    let kind = match attr & 0x03 {
                        0 => "control", 1 => "isochronous", 2 => "bulk", 3 => "interrupt", _ => "?",
                    };
                    eps.push(json!({
                        "address": format!("0x{:02X}", addr),
                        "ep": addr & 0x0F,
                        "dir": if addr & 0x80 != 0 { "IN" } else { "OUT" },
                        "type": kind,
                        "maxPacket": mps,
                        "interval": interval,
                    }));
                }
            }
            _ => {}
        }
        i += blen;
    }
    if let Some((n, alt, cls, eps)) = cur.take() {
        ifaces.push(json!({ "number": n, "alt": alt, "class": cls, "endpoints": eps }));
    }
    Some(json!({
        "numInterfaces": data[4],
        "selfPowered": data[7] & 0x40 != 0,
        "maxPowerMa": data[8] as u32 * 2,
        "interfaces": ifaces,
    }))
}

/// 打开一个 Hub，逐端口读连接信息；本身是 Hub 的端口递归下去
unsafe fn read_hub(inst: &str, path: &str, depth: u32, budget: &mut u32) -> Result<Value, String> {
    if depth > 6 || *budget == 0 { return Err("递归过深".into()); }
    *budget -= 1;
    let h = CreateFileW(
        wide(path).as_ptr(),
        GENERIC_WRITE,
        FILE_SHARE_WRITE | FILE_SHARE_READ,
        std::ptr::null_mut(),
        OPEN_EXISTING,
        0,
        std::ptr::null_mut(),
    );
    if h == INVALID_HANDLE_VALUE {
        return Err(format!("CreateFile err={} path={}", GetLastError(), path));
    }
    let mut node: USB_NODE_INFORMATION = std::mem::zeroed();
    let mut ret = 0u32;
    let ok = DeviceIoControl(
        h,
        IOCTL_USB_GET_NODE_INFORMATION,
        &mut node as *mut USB_NODE_INFORMATION as *const _,
        std::mem::size_of::<USB_NODE_INFORMATION>() as u32,
        &mut node as *mut USB_NODE_INFORMATION as *mut _,
        std::mem::size_of::<USB_NODE_INFORMATION>() as u32,
        &mut ret,
        std::ptr::null_mut(),
    );
    if ok == 0 {
        let e = GetLastError();
        CloseHandle(h);
        return Err(format!("IOCTL_USB_GET_NODE_INFORMATION err={e}"));
    }
    let ports = node.u.HubInformation.HubDescriptor.bNumberOfPorts;
    let mut list = Vec::new();
    for port in 1..=ports as u32 {
        let mut buf = vec![0u8; 2048];
        let ci = buf.as_mut_ptr() as *mut USB_NODE_CONNECTION_INFORMATION_EX;
        (*ci).ConnectionIndex = port;
        let ok = DeviceIoControl(
            h,
            IOCTL_USB_GET_NODE_CONNECTION_INFORMATION_EX,
            ci as *const _,
            buf.len() as u32,
            ci as *mut _,
            buf.len() as u32,
            &mut ret,
            std::ptr::null_mut(),
        );
        if ok == 0 { continue; }
        let ci = &*ci;
        if ci.ConnectionStatus != 1 { continue; } // DeviceConnected
        // packed struct：用 read_unaligned 整体拷到本地再取字段
        let d: USB_DEVICE_DESCRIPTOR = std::ptr::read_unaligned(std::ptr::addr_of!(ci.DeviceDescriptor));
        // packed 结构体：字段按值拷出来再用（直接取引用会报 unaligned）
        let (vid, pid, bcd_usb, bcd_dev, dclass, dsub, dproto, ncfg) = (
            d.idVendor, d.idProduct, d.bcdUSB, d.bcdDevice,
            d.bDeviceClass, d.bDeviceSubClass, d.bDeviceProtocol, d.bNumConfigurations,
        );
        let addr = ci.DeviceAddress; // packed：先按值取出来
        let mut entry = json!({
            "port": port,
            "addr": addr,
            "speed": speed_name(ci.Speed),
            "vid": format!("{:04X}", vid),
            "pid": format!("{:04X}", pid),
            "bcdUSB": format!("{:04X}", bcd_usb),
            "bcdDevice": format!("{:04X}", bcd_dev),
            "class": dclass,
            "subClass": dsub,
            "protocol": dproto,
            "isHub": ci.DeviceIsHub,
            "numConfigs": ncfg,
        });
        if let Some(cfg) = read_config_descriptor(h, port) {
            entry["config"] = cfg;
        }
        if ci.DeviceIsHub {
            let mut name_buf = vec![0u8; 1024];
            let cn = name_buf.as_mut_ptr() as *mut USB_NODE_CONNECTION_NAME;
            (*cn).ConnectionIndex = port;
            let ok = DeviceIoControl(
                h,
                IOCTL_USB_GET_NODE_CONNECTION_NAME,
                cn as *const _,
                name_buf.len() as u32,
                cn as *mut _,
                name_buf.len() as u32,
                &mut ret,
                std::ptr::null_mut(),
            );
            if ok != 0 {
                // packed struct：NodeName 用原始指针读，别取引用
                let wp = std::ptr::addr_of!((*cn).NodeName) as *const u16;
                let mut n = 0usize;
                while n < 256 && *wp.add(n) != 0 { n += 1; }
                let units: Vec<u16> = (0..n).map(|i| *wp.add(i)).collect();
                let name = String::from_utf16_lossy(&units);
                if !name.is_empty() {
                    let sub_path = hub_device_path(&name);
                    if let Ok(sub) = read_hub("", &sub_path, depth + 1, budget) {
                        entry["hub"] = sub;
                    }
                }
            }
        }
        list.push(entry);
    }
    CloseHandle(h);
    Ok(json!({ "instance": inst, "ports": list }))
}


/// 同步快照：设备列表 + Hub 树（Hub 部分需要管理员）
pub fn usb_snapshot() -> Value {
    let devices = list_devices();
    let hubs_paths = unsafe { hub_interface_paths() };
    let mut hubs = Vec::new();
    let mut warnings = Vec::new();
    let mut budget = 64u32;
    for (inst, path) in &hubs_paths {
        match unsafe { read_hub(inst, path, 0, &mut budget) } {
            Ok(v) => hubs.push(v),
            Err(e) => warnings.push(format!("打不开 Hub：{inst} → {e}")),
        }
    }
    if hubs.is_empty() {
        warnings.push("没读到 Hub 端口（普通权限下 Windows 不允许打开 Hub）。下面的设备列表仍然可用；要看端口/描述符点「以管理员身份读取」。".into());
    }
    json!({
        "devices": devices,
        "serial": serial_ports(),
        "hubs": hubs,
        "warnings": warnings,
        "admin": !hubs.is_empty(),
        "needAdmin": hubs.is_empty(),
    })
}

/// 提权子进程用：把快照写到文件（不经过 Tauri）
pub fn usb_dump_to(path: &str) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("缺少输出路径".into());
    }
    let v = usb_snapshot();
    let txt = serde_json::to_string(&v).map_err(|e| e.to_string())?;
    std::fs::write(path, txt).map_err(|e| format!("写文件失败：{e}"))
}

/// 普通权限：设备列表一定有；Hub 端口/描述符可能读不到（needAdmin=true）
#[tauri::command]
pub async fn usb_diag() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(usb_snapshot)
        .await
        .map_err(|e| format!("后台任务失败：{e}"))
}

fn hub_device_path(name: &str) -> String {
    if name.starts_with(r"\\.\") || name.starts_with(r"\\?\") {
        name.to_string()
    } else {
        format!(r"\\.\{name}")
    }
}

fn build_elevated_dump_ps(exe: &std::path::Path, out: &std::path::Path) -> String {
    let exe_esc = exe.display().to_string().replace('\'', "''");
    let out_esc = out
        .display()
        .to_string()
        .replace('\'', "''")
        .replace('"', r#"\""#);
    // Start-Process -ArgumentList 用空格拼参数数组但不自动加引号；在 PowerShell 单引号内
    // 直接写普通双引号（不要写 \"，单引号内反斜杠是字面量），让 Win32 CommandLineToArgvW
    // 正确解析含空格的路径。
    format!(
        "$p = Start-Process -FilePath '{exe_esc}' -ArgumentList '--usb-dump','\"{out_esc}\"' -Verb RunAs -Wait -WindowStyle Hidden -PassThru; exit $p.ExitCode"
    )
}

/// 提权读取：拉起自己（--usb-dump），弹一次 UAC，把带端口/描述符的 JSON 读回来
#[tauri::command]
pub async fn usb_diag_elevated() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let exe = std::env::current_exe().map_err(|e| format!("取 exe 路径失败：{e}"))?;
        let out = std::env::temp_dir().join(format!("kdock-usb-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&out);
        let ps = build_elevated_dump_ps(&exe, &out);
        let st = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps])
            .status()
            .map_err(|e| format!("启动提权进程失败：{e}"))?;
        if !st.success() {
            return Err("提权失败或用户取消了 UAC".into());
        }
        let txt = std::fs::read_to_string(&out).map_err(|e| format!("读取结果失败：{e}"))?;
        let _ = std::fs::remove_file(&out);
        serde_json::from_str(&txt).map_err(|e| format!("解析结果失败：{e}"))
    })
    .await
    .map_err(|e| format!("后台任务失败：{e}"))?
}
