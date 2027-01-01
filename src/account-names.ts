/** The names e-arveldaja keeps for a chart account. Both can be edited by the company. */
interface AccountNames {
  name_est?: string | null;
  name_eng?: string | null;
}

function distinctEnglishName(account: AccountNames | null | undefined): string | undefined {
  const english = account?.name_eng;
  return english?.trim() && english.trim() !== account?.name_est?.trim() ? english : undefined;
}

/** Spread beside the Estonian name: `{ [field]: English name }`, or nothing when it is missing or the same. */
export function englishName<K extends string = "name_eng">(
  account: AccountNames | null | undefined, field: K = "name_eng" as K,
): NoInfer<{ [P in K]?: string }> {
  const english = distinctEnglishName(account);
  return (english ? { [field]: english } : {}) as NoInfer<{ [P in K]?: string }>;
}

/** An account in an English message: "English name / Estonian name", or the one name there is. */
export function accountLabel(account: AccountNames): string {
  const english = distinctEnglishName(account);
  return english && account.name_est?.trim() ? `${english} / ${account.name_est}` : account.name_est || english || "";
}
