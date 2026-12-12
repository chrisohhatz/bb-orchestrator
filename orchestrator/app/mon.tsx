// An agent's Pokémon (mons.ts): the animated sprite, or the still one under prefers-reduced-motion (picked by the
// browser through <picture>, so no JS reads the setting). A fixed box from the first paint, so a sprite that loads late
// moves nothing (Needs you arms cards by position). An unknown mon or an image that fails falls back to the role avatar.
// 2026-11-17: the box is shadcn's Avatar (app/ui) in its sprite variant (contained, pixelated, unclipped, bobbing); the
// fallback is the Avatar's neutral initial of the role.
import { styleHref } from "./style-href.ts";
import { useState, type CSSProperties } from "react";
import { isShiny, monSprite } from "../mons.ts";
import { spriteMon } from "./faces.ts";
import { digimonFrames } from "../digimon-sprites.ts";
import { Avatar, AvatarFallback } from "./ui/avatar.tsx";
import { ROLE_TONES, roleOf } from "./palette.ts";

/**
 * The box is the sprite's (any size, the CoS's boosted one too), inline-level as before; the Avatar's sprite variant draws
 * the image in it (the still png has its own padding, the animated gif is cropped: `contain` keeps both whole).
 */
const MON_CSS = `
[data-orch] .orch-mon { flex: none; }
`;

const DIGIMON_CSS = `
[data-orch] .orch-mon[data-theme="digimon"][data-mon] { display: inline-grid; place-items: center; grid-template: 100% / 100%; }
[data-orch] .orch-mon[data-theme="digimon"][data-mon] img { width: calc(var(--mon) * 1.25); height: calc(var(--mon) * 1.25); width: round(nearest, calc(var(--mon) * 1.25), 1px); height: round(nearest, calc(var(--mon) * 1.25), 1px); max-width: none; object-fit: contain; image-rendering: pixelated; grid-area: 1 / 1; animation: orch-mon-bob 3s ease-in-out infinite, orch-mon-frame 1s steps(1, end) infinite; }
[data-orch] .orch-mon[data-theme="digimon"][data-mon] img + img { opacity: 0; }
@keyframes orch-mon-bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-2px); } }
@keyframes orch-mon-frame { 0% { opacity: 1; } 50%, 100% { opacity: 0; } }
@media (prefers-reduced-motion: reduce) { [data-orch] .orch-mon[data-theme="digimon"][data-mon] img { animation: none; } }
`;

const AVATAR_SIZES = [16, 20, 24, 32, 40, 48] as const;

/**
 * `size` is the box in px; the CoS's Rayquaza gets a quarter more, unless `boost` is off (a row it must line up in).
 * `dex`: the server's number for `mon`, for a personas pack's line (2026-11-18, faces.ts spriteMon).
 */
export function MonSprite({ mon, dex, address, size = 32, boost = true }: { mon: string | null | undefined; dex?: number | null; address: string; size?: number; boost?: boolean }) {
  const m = spriteMon(mon, dex);
  const role = roleOf(address);
  const box = role === "cos" && boost ? Math.round(size * 1.25) : size; // side by side with others, the same box
  const shiny = m?.theme !== "digimon" && isShiny(role);
  const frames = m ? digimonFrames(m) : null;
  const still = m && !frames ? monSprite(m, false, shiny) : null;
  const moving = m && !frames ? monSprite(m, true, shiny) : null;
  const sprite = frames?.[0] ?? moving;
  const [failed, setFailed] = useState<string | null>(null);
  const style = { "--mon": `${box}px`, width: box, height: box } as CSSProperties; // inline, so the box holds outside [data-orch] too
  const label = m ? `${shiny ? "Shiny " : ""}${m.name} · ${address}` : address;

  const named = AVATAR_SIZES.find((x) => x === box);

  return (
    <Avatar variant="sprite" className="orch-mon inline-flex align-middle" size={named ? (String(named) as `${typeof named}`) : "default"} style={style} title={label} data-mon={m?.name ?? ""} data-theme={frames ? "digimon" : undefined}>
      <style href={styleHref("orch-mon", MON_CSS)} precedence="default">
        {MON_CSS}
      </style>
      {m && frames && failed !== sprite ? (
        <>
          <style href={styleHref("orch-mon-digimon", DIGIMON_CSS)} precedence="default">
            {DIGIMON_CSS}
          </style>
          {frames.map((src, frame) => (
            <img key={src} src={src} alt={frame === 0 ? m.name : ""} aria-hidden={frame === 1 ? true : undefined} width={box} height={box} loading="lazy" decoding="async" draggable={false} style={{ animationDelay: `${-(m.dex % 7) * 0.43}s, ${-(m.dex % 7) * 0.43 - frame * 0.5}s` }} onError={() => setFailed(frames[0])} />
          ))}
        </>
      ) : m && moving && still && failed !== sprite ? (
        <picture>
          <source srcSet={still} media="(prefers-reduced-motion: reduce)" />
          {/* each sprite bobs on its own phase, so a list doesn't move in step */}
          <img src={moving} alt={m.name} width={box} height={box} loading="lazy" decoding="async" draggable={false} style={{ animationDelay: `${-(m.dex % 7) * 0.43}s` }} onError={() => setFailed(moving)} />
        </picture>
      ) : (
        <AvatarFallback aria-label={label} className="font-medium">
          {role ? ROLE_TONES[role].label.slice(0, 1).toUpperCase() : "?"}
        </AvatarFallback>
      )}
    </Avatar>
  );
}
