// Walk both directions independently. A shared queue gives the shortest distance
// from any selected root, even when the graph has cycles or multiple roots.
export function traceRuntimeCalls(nodes, edges, roots, limit = Infinity) {
  const incoming = new Map(nodes.map(n => [n.addr, []]));
  const outgoing = new Map(nodes.map(n => [n.addr, []]));
  for (const edge of edges) {
    if (!incoming.has(edge.to) || !outgoing.has(edge.from)) continue;
    incoming.get(edge.to).push(edge);
    outgoing.get(edge.from).push(edge);
  }
  const visit = (links, field) => {
    const queue = [...new Set(roots)].filter(addr => links.has(addr));
    const reached = new Set(queue);
    const paths = new Set();
    let start = 0;
    for (let depth = 0; start < queue.length && depth < limit; depth++) {
      const end = queue.length;
      while (start < end) {
        for (const edge of links.get(queue[start++])) {
          paths.add(edge);
          if (reached.has(edge[field])) continue;
          reached.add(edge[field]);
          queue.push(edge[field]);
        }
      }
    }
    return { reached, paths };
  };
  const up = visit(incoming, "from"), down = visit(outgoing, "to");
  return { up: up.reached, down: down.reached, callers: up.paths, callees: down.paths };
}
