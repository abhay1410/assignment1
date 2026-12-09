// Draws p99 latency against the number of clients, before and after the fix, from the saved
// results, as an SVG for the README:
//
//   node load/chart.ts            -> load/p99-by-clients.svg
//
// Colours are the validated two-slot palette (blue, then orange), stepped separately for light
// and dark; the orange sits under 3:1 on white, so every line is also labelled in text.

import { readFile, writeFile } from "node:fs/promises";

type Stage = { connections: number; requestsPerSecond: number; latencyMs: { p99: number } };
const load = async (label: string) =>
  (JSON.parse(await readFile(new URL(`./results/${label}.json`, import.meta.url), "utf8")).stages as Stage[]);

const series = [
  { key: "before", name: "Before: locking transaction", stages: await load("ramp-before") },
  { key: "after", name: "After: one UPDATE", stages: await load("ramp-after") },
];

const width = 760, height = 440;
const plot = { left: 72, right: width - 190, top: 96, bottom: height - 62 };
const clients = series[0].stages.map((stage) => stage.connections);
const maxClients = Math.max(...clients);
const yMax = Math.ceil(Math.max(...series.flatMap((s) => s.stages.map((stage) => stage.latencyMs.p99))) / 200) * 200;

// Clients grow 250-fold, so x is logarithmic: each stage gets readable room.
const x = (c: number) => plot.left + (Math.log(c) / Math.log(maxClients)) * (plot.right - plot.left);
const y = (ms: number) => plot.bottom - (ms / yMax) * (plot.bottom - plot.top);
const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");

const parts: string[] = [];
// Gridlines and y ticks: hairline, solid, recessive.
for (let ms = 0; ms <= yMax; ms += 200) {
  parts.push(`<line class="grid" x1="${plot.left}" x2="${plot.right}" y1="${y(ms)}" y2="${y(ms)}"/>`);
  parts.push(`<text class="tick" x="${plot.left - 10}" y="${y(ms) + 4}" text-anchor="end">${fmt(ms)}</text>`);
}
for (const c of clients) {
  parts.push(`<line class="grid" x1="${x(c)}" x2="${x(c)}" y1="${plot.bottom}" y2="${plot.bottom + 5}"/>`);
  parts.push(`<text class="tick" x="${x(c)}" y="${plot.bottom + 20}" text-anchor="middle">${c}</text>`);
}
parts.push(`<text class="axis" x="${(plot.left + plot.right) / 2}" y="${height - 18}" text-anchor="middle">Concurrent clients (log scale)</text>`);
parts.push(`<text class="axis" transform="translate(20 ${(plot.top + plot.bottom) / 2}) rotate(-90)" text-anchor="middle">p99 latency (ms)</text>`);

for (const s of series) {
  const points = s.stages.map((stage) => [x(stage.connections), y(stage.latencyMs.p99)] as const);
  parts.push(`<polyline class="line ${s.key}" points="${points.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(" ")}"/>`);
  s.stages.forEach((stage, index) => {
    const [px, py] = points[index];
    parts.push(`<circle class="dot ${s.key}" cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4">` +
      `<title>${escape(s.name)}, ${stage.connections} clients: p99 ${fmt(stage.latencyMs.p99)} ms at ${fmt(stage.requestsPerSecond)} req/s</title></circle>`);
  });
  // Direct label at the line's end: a short key in the series colour, the text in text ink.
  const last = s.stages.at(-1)!;
  const [lx, ly] = points.at(-1)!;
  parts.push(`<line class="key ${s.key}" x1="${lx + 12}" x2="${lx + 24}" y1="${ly}" y2="${ly}"/>`);
  parts.push(`<text class="label" x="${lx + 30}" y="${ly - 3}">${s.key === "before" ? "Before" : "After"}</text>`);
  parts.push(`<text class="value" x="${lx + 30}" y="${ly + 13}">${fmt(last.latencyMs.p99)} ms</text>`);
}

// Legend, above the plot.
let legendX = plot.left;
for (const s of series) {
  parts.push(`<line class="key ${s.key}" x1="${legendX}" x2="${legendX + 18}" y1="78" y2="78"/>`);
  parts.push(`<circle class="dot ${s.key}" cx="${legendX + 9}" cy="78" r="4"/>`);
  parts.push(`<text class="legend" x="${legendX + 26}" y="82">${escape(s.name)}</text>`);
  legendX += 26 + s.name.length * 7.4 + 28;
}

const before = series[0].stages.at(-1)!, after = series[1].stages.at(-1)!;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="title desc">
<title id="title">p99 latency as clients increase, before and after the rate limiter fix</title>
<desc id="desc">Local load test, 30 seconds per stage. At ${maxClients} clients p99 fell from ${fmt(before.latencyMs.p99)} ms to ${fmt(after.latencyMs.p99)} ms. Full numbers are in the README tables and load/results.</desc>
<style>
  svg { --surface: #ffffff; --text-primary: #191919; --text-secondary: #666666; --grid: #e6e6e6;
        --before: #257de0; --after: #f47230; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  @media (prefers-color-scheme: dark) {
    svg { --surface: #191919; --text-primary: #efefef; --text-secondary: #9c9c9c; --grid: #333333;
          --before: #338ced; --after: #e76624; }
  }
  .bg { fill: var(--surface); }
  .title { fill: var(--text-primary); font-size: 17px; font-weight: 650; }
  .subtitle { fill: var(--text-secondary); font-size: 12.5px; }
  .grid { stroke: var(--grid); stroke-width: 1; }
  .tick, .axis { fill: var(--text-secondary); font-size: 12px; }
  .legend, .label { fill: var(--text-primary); font-size: 12.5px; }
  .label { font-weight: 650; }
  .value { fill: var(--text-secondary); font-size: 12px; }
  .line { fill: none; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
  .key { stroke-width: 2; stroke-linecap: round; }
  .dot { stroke: var(--surface); stroke-width: 2; }
  .before.line, .before.key { stroke: var(--before); } .before.dot { fill: var(--before); }
  .after.line, .after.key { stroke: var(--after); } .after.dot { fill: var(--after); }
</style>
<rect class="bg" width="100%" height="100%" rx="8"/>
<text class="title" x="${plot.left}" y="34">p99 latency as clients increase</text>
<text class="subtitle" x="${plot.left}" y="54">Local load test of /api/v1, 30 s per stage, 85% reads. Lower is better.</text>
${parts.join("\n")}
</svg>
`;
await writeFile(new URL("./p99-by-clients.svg", import.meta.url), svg);
console.log("Wrote load/p99-by-clients.svg");
