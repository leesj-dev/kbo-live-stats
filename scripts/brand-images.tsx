/**
 * Regenerate the committed brand images from app/icon.svg.
 *
 *   npm run brand:images            # latest season with results
 *   npm run brand:images -- 2026    # a specific season's chart on the OG card
 *
 * Writes app/favicon.ico, app/apple-icon.png and app/opengraph-image.png. The
 * card's lines are that season's real margins, read from the database or, when
 * DATABASE_URL is unset, from data/<season>.json (npm run snapshot).
 */
import { config } from "dotenv";
config({ path: ".env.local" });

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ImageResponse } from "next/og";
import sharp from "sharp";
import { getSeasonRows } from "../lib/data";
import { startedSeasons } from "../lib/seasons";
import { buildChartPayload, type ChartPayload } from "../lib/stats";
import { TEAM_COLORS } from "../lib/teams";

const app = (name: string) => path.join(process.cwd(), "app", name);
const font = (weight: string) =>
  readFile(path.join(process.cwd(), `node_modules/pretendard/dist/public/static/Pretendard-${weight}.otf`));
const dataUri = (svg: string) => `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;

const W = 1200;
const H = 630;

// ICO container holding PNG images (supported by every current browser).
function ico(images: { size: number; png: Buffer }[]): Buffer {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, png }, i) => {
    const at = 6 + 16 * i;
    head.writeUInt8(size, at);
    head.writeUInt8(size, at + 1);
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(png.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.png)]);
}

// Every team's margin line across the lower part of the card.
function chartSvg(payload: ChartPayload): string {
  const all = payload.teams.flatMap((t) => payload.byDate[t].map((p) => p.margin ?? 0));
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  const box = { left: 72, right: W - 84, top: 250, bottom: H - 48 };
  const x = (i: number) => box.left + (i / Math.max(1, payload.dates.length - 1)) * (box.right - box.left);
  const y = (m: number) => box.top + (1 - (m - lo) / (hi - lo || 1)) * (box.bottom - box.top);
  const lines = payload.teams.map((team) => {
    const pts = payload.byDate[team].flatMap((p, i) => (p.margin == null ? [] : [[x(i), y(p.margin)]]));
    const [ex, ey] = pts[pts.length - 1];
    const d = pts.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)} ${py.toFixed(1)}`).join("");
    return `<path d="${d}" fill="none" stroke="${TEAM_COLORS[team]}" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${ex}" cy="${ey}" r="7" fill="${TEAM_COLORS[team]}"/>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><path d="M${box.left} ${y(0)}H${box.right}" stroke="#f4c20d" stroke-opacity=".45" stroke-width="2"/>${lines.reverse().join("")}</svg>`;
}

async function ogCard(icon: string, payload: ChartPayload): Promise<Buffer> {
  const image = new ImageResponse(
    <div
      style={{
        width: W,
        height: H,
        display: "flex",
        background: "linear-gradient(180deg, #1d1d21, #09090b 65%)",
        fontFamily: "Pretendard",
      }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        alt=""
        src={dataUri(chartSvg(payload))}
        width={W}
        height={H}
        style={{ position: "absolute", left: 0, top: 0 }}
      />
      <div style={{ display: "flex", alignItems: "center", position: "absolute", left: 72, top: 64 }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img alt="" src={dataUri(icon)} width={124} height={124} />
        <div style={{ display: "flex", flexDirection: "column", marginLeft: 34 }}>
          <div style={{ display: "flex", fontSize: 84, fontWeight: 800, lineHeight: 1, color: "#f4f4f5" }}>
            KBO <span style={{ color: "#a1a1aa", marginLeft: 20 }}>144</span>
          </div>
          <div
            style={{ display: "flex", marginTop: 18, fontSize: 34, fontWeight: 600, lineHeight: 1, color: "#d4d4d8" }}
          >
            KBO 리그 승패마진과 경기별 승리확률
          </div>
        </div>
      </div>
    </div>,
    {
      width: W,
      height: H,
      fonts: [
        { name: "Pretendard", data: await font("ExtraBold"), weight: 800 },
        { name: "Pretendard", data: await font("SemiBold"), weight: 600 },
      ],
    },
  );
  return sharp(Buffer.from(await image.arrayBuffer()))
    .png({ palette: true, quality: 95 })
    .toBuffer();
}

async function latestPayload(): Promise<ChartPayload> {
  const seasons = process.argv[2] ? [Number(process.argv[2])] : startedSeasons();
  for (const season of seasons) {
    const rows = await getSeasonRows(season);
    if (rows.length) return buildChartPayload(season, rows);
  }
  throw new Error("No season results found; set DATABASE_URL or run `npm run snapshot -- <season>` first.");
}

async function main() {
  const icon = await readFile(app("icon.svg"), "utf8");
  const render = (svg: string, size: number) =>
    sharp(Buffer.from(svg), { density: 72 * (size / 32) * 2 })
      .resize(size, size)
      .png()
      .toBuffer();

  await writeFile(
    app("favicon.ico"),
    ico(await Promise.all([16, 32, 48].map(async (size) => ({ size, png: await render(icon, size) })))),
  );
  // iOS applies its own corner mask, so the tile must fill the square.
  await writeFile(app("apple-icon.png"), await render(icon.replace(' rx="8"', ""), 180));
  await writeFile(app("opengraph-image.png"), await ogCard(icon, await latestPayload()));
  console.log("wrote favicon.ico, apple-icon.png, opengraph-image.png");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
