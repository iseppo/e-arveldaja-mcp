// Shared grading helpers for case modules. Must NOT import ../grade.mjs
// (grade.mjs → cases/index.mjs → *.grade.mjs would form a top-level-await cycle).

export const check = (label, ok) => ({ label, ok: Boolean(ok) });

/** Digits-only id set from answer.affected_ids. */
export const ids = answer => new Set((answer?.affected_ids ?? []).map(value => String(value).replace(/\D/g, "")).filter(Boolean));
export const hasIds = (answer, ...wanted) => wanted.every(id => ids(answer).has(String(id)));

/** Every number in amounts_cents (incl. the nested `other` map), as given. */
export const amounts = answer => {
  const out = [];
  const walk = value => { if (typeof value === "number") out.push(value); else if (value && typeof value === "object") Object.values(value).forEach(walk); };
  walk(answer?.amounts_cents ?? {});
  return out;
};
