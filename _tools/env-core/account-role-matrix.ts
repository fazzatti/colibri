/** Account-creation role equivalence classes and boundary inputs, not apply logic. */
export const accountRoles = [
  { name: "all-distinct", funder: 1, sponsor: 2 },
  { name: "sponsor-funder", funder: 1, sponsor: 1 },
  { name: "sponsor-payer", funder: 1, sponsor: 0 },
  { name: "funder-payer", funder: 0, sponsor: 1 },
  { name: "all-same", funder: 0, sponsor: 0 },
] as const;
const counters = [
  { name: "raw-overflow", count: 0xffffffff, rich: false, overflow: true },
  { name: "raw-capacity", count: 0xfffffffd, rich: false, overflow: false },
  { name: "combined-overflow", count: 0xfffffffd, rich: true, overflow: true },
  { name: "combined-capacity", count: 0xfffffffc, rich: true, overflow: false },
] as const;
/** One explicit actor, envelope and native-boundary test input. */
export interface AccountRoleCase {
  name: string;
  role: typeof accountRoles[number];
  counter: typeof counters[number];
  wrapped: boolean;
  delta: number;
  kind: "reserve" | "funding";
}

/** Every row remains a named normal test; no capability or outcome is skipped. */
export function accountRoleCases(): AccountRoleCase[] {
  const rows: AccountRoleCase[] = [];
  for (const role of accountRoles) {
    for (const wrapped of [false, true]) {
      for (const delta of [-1, 0, 1]) {
        for (const counter of counters) {
          const suffix = `${role.name}/${
            wrapped ? "fee-bump" : "ordinary"
          }/${counter.name}/delta=${delta}`;
          rows.push({
            name: `reserve/${suffix}`,
            role,
            counter,
            wrapped,
            delta,
            kind: "reserve",
          });
          if (role.funder === role.sponsor && !counter.overflow) {
            rows.push({
              name: `funding/${suffix}`,
              role,
              counter,
              wrapped,
              delta,
              kind: "funding",
            });
          }
        }
      }
    }
  }
  return rows;
}
