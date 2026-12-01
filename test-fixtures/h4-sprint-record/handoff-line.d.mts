export const HANDOFF_FIELDS: string[];
export function parseHandoffFields(line: string | unknown[]): {
  fields: Record<string, string>;
  missing: string[];
  duplicates: string[];
  unsafe: string[];
};
