import type { JobSourceDef } from "../types";
import { ashby, greenhouse, lever, personio, recruitee, smartrecruiters, workable, workday } from "./ats";
import { arbeitnow, himalayas, hn, jobicy, linkedinGuest, remoteok, remotive, wwr } from "./boards";
import { cutshort, instahyre, naukri } from "./browser-sites";

export * from "./ats";
export * from "./boards";
export * from "./browser-sites";

/** Every connector (SPEC §8.2). `browser: true` sources (Naukri, Instahyre, Cutshort) render in the logged-in Chrome on the browser queue. */
export const CONNECTORS: Record<string, JobSourceDef> = Object.fromEntries(
  [
    greenhouse,
    lever,
    ashby,
    smartrecruiters,
    workable,
    recruitee,
    personio,
    workday,
    remoteok,
    remotive,
    himalayas,
    jobicy,
    wwr,
    arbeitnow,
    hn,
    linkedinGuest,
    naukri,
    instahyre,
    cutshort,
  ].map((c) => [c.type, c]),
);

export const ATS_TYPES = [
  "greenhouse",
  "lever",
  "ashby",
  "smartrecruiters",
  "workable",
  "recruitee",
  "personio",
  "workday",
] as const;
export const BOARD_TYPES = ["remoteok", "remotive", "himalayas", "jobicy", "wwr", "arbeitnow", "hn"] as const;

export function getConnector(type: string): JobSourceDef {
  const c = CONNECTORS[type];
  if (!c) throw new Error(`unknown source type ${type}`);
  return c;
}
