export function summarizeRouting(netNames: string[], details: any[], namesKnown = true) {
  const names = [
    ...new Set([...netNames, ...details.map((net) => String(net?.name ?? net?.netName ?? "")).filter(Boolean)])
  ];
  const byName = new Map(details.map((net) => [String(net?.name ?? net?.netName ?? ""), net]));
  const unroutedNetNames: string[] = [];
  const unknownNetNames: string[] = [];
  let routed = 0;
  for (const name of names) {
    const net = byName.get(name);
    // Track length/count cannot prove that every pad in a net is connected.
    if (typeof net?.unroutedCount === "number" && Number.isFinite(net.unroutedCount) && net.unroutedCount >= 0) {
      if (net.unroutedCount === 0) routed++;
      else unroutedNetNames.push(name);
    } else if (net?.isRouted === true) routed++;
    else if (net?.isRouted === false) unroutedNetNames.push(name);
    else unknownNetNames.push(name);
  }
  const countsKnown = namesKnown && unknownNetNames.length === 0;
  return {
    totalNets: names.length,
    countsKnown,
    routedNets: countsKnown ? routed : null,
    unroutedNets: countsKnown ? unroutedNetNames.length : null,
    completionPercent: countsKnown ? (names.length ? Math.round((routed / names.length) * 1000) / 10 : 100) : null,
    unroutedNetNames,
    unknownNetNames,
    warnings: countsKnown
      ? []
      : ["Routing completeness is unknown: native connectivity evidence is unavailable for some nets."]
  };
}
