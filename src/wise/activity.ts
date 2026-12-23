import { z } from "zod";
import { sameCompanyIdentity, normalizeCompanyName } from "../company-name.js";
import { addUtcDays } from "../date-utils.js";
import { todayInTallinn } from "../local-date.js";
import { isStrictDate } from "../strict-date.js";
import { isWiseCounterpartyName, WISE_BANK_ACCOUNT_NAME_MAX_LENGTH } from "./preflight.js";
import { approvalDigest } from "./projection.js";
import type { WiseRow } from "./types.js";
import type { ReviewedFx } from "./activity-identity.js";

const name = z.string().min(1).max(WISE_BANK_ACCOUNT_NAME_MAX_LENGTH)
  .refine(value => value === value.trim() && !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value));
const id = z.string().min(1).max(512).regex(/^[^\s\p{Cc}\p{Cf}]+$/u);
const date = z.string().length(10).refine(isStrictDate);
const reference = z.string().min(1).max(140).refine(value => value === value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value));

// A selection, never an assertion of complete account coverage. Keep the
// owner's independent evidence beside, and distinct from, the display data.
export const activitySchema = z.object({
  profileId: z.number().int().positive(),
  balanceId: z.number().int().positive(),
  companyName: name,
  date_from: date,
  date_to: date,
  incomingIds: z.array(id).max(100),
  outgoingIds: z.array(id).max(100),
  activities: z.array(z.object({
    id, type: z.string().min(1).max(80),
    resource: z.object({ id, type: z.string().min(1).max(80) }).strict().optional(),
    status: z.string().max(80).optional(),
    visibleOn: z.string().max(48).optional(),
    primaryAmount: z.string().max(128).optional(),
    secondaryAmount: z.string().max(128).optional(),
    title: z.string().max(512).optional(),
    description: z.string().max(1024).optional(),
    verified: z.object({
      wise_id: id,
      booking_date: date,
      amount_eur: z.string().max(32),
      counterparty: name,
      direction: z.enum(["IN", "OUT"]),
      // EUR-only third-party payments.
      fee_free_third_party_settled_on_balance: z.boolean().optional(),
      // Outgoing card payment in another currency, debited from this EUR
      // balance: amount_eur is the EUR debited, fee included and not separated.
      foreign_card_payment_settled_in_eur: z.boolean().optional(),
      foreign_amount: z.string().max(32).optional(),
      foreign_currency: z.string().max(3).optional(),
      // Untagged ledger transaction IDs the owner confirmed are a different
      // payment, releasing wise_possible_manual_duplicate for exactly those.
      not_duplicate_of: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1).max(20)
        .refine(ids => new Set(ids).size === ids.length).optional(),
      // The payment reference as Wise shows it on the transfer itself (the
      // activity list omits it). Stored as ref_number like the CSV Reference.
      reference: reference.optional().describe("Copied exactly from Wise (the transfer's own reference in Wise search or transfer details). Never from the invoice, its number or the document; omit when Wise shows none."),
      // The owner's answer for an outgoing transfer to a payroll recipient
      // without a reference: salary (payroll liability) or an advance/other.
      payroll_recipient_purpose: z.enum(["salary", "advance_or_other"]).optional(),
    }).strict().optional(),
  }).strict()).min(1).max(40),
}).strict();

export type ActivityInput = z.infer<typeof activitySchema>;
type Activity = ActivityInput["activities"][number];

export interface ReviewedActivity {
  rows: WiseRow[];
  digest: string;
  profileId: number;
  balanceId: number;
  companyName: string;
}

export interface ActivityReview {
  reviewed: ReviewedActivity;
  held: { index: number; reason: string }[];
}

// Display text can only corroborate independently verified cents. Accept
// exactly the English grouping and positive marker for the filtered direction.
function displayAmount(display: string, direction: "IN" | "OUT"): ReviewedFx | undefined {
  const match = direction === "IN" ? /^<positive>\+ ([\d,.]+) ([A-Z]{3})<\/positive>$/.exec(display)
    : /^([\d,.]+) ([A-Z]{3})$/.exec(display);
  const amount = match && /^(0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)(?:\.(\d{1,2}))?$/.exec(match[1]!);
  // At most 10 integer digits, as for the verified EUR amount and reviewedFx.
  return amount && amount[1]!.replaceAll(",", "").length <= 10 ? { currency: match[2]!, amount: amount[1]!.replaceAll(",", "") + "." + (amount[2] ?? "").padEnd(2, "0") } : undefined;
}

function matchesAmount(display: string, direction: "IN" | "OUT", verified: string): boolean {
  if (!/^(?:0|[1-9]\d{0,9})\.\d{2}$/.test(verified) || verified === "0.00") return false;
  const shown = displayAmount(display, direction);
  return shown?.currency === "EUR" && shown.amount === verified;
}

// Exactly one EUR and one foreign amount on an outgoing-only card payment.
// Anything else, or an amount that cannot be read, stays multiple_amounts.
function foreignCardSides(input: ActivityInput, activity: Activity): { eur: string; fx: ReviewedFx } | undefined {
  if (input.outgoingIds.filter(id => id === activity.id).length !== 1 || input.incomingIds.includes(activity.id)) return undefined;
  const displays = [activity.primaryAmount ?? "", activity.secondaryAmount ?? ""];
  const sides = displays.map(display => displayAmount(display, "OUT"));
  const eur = sides.findIndex(side => side?.currency === "EUR");
  const fx = sides.find(side => side !== undefined && side.currency !== "EUR");
  if (sides.some(side => !side || side.amount === "0.00") || eur < 0 || !fx || sides.filter(side => side?.currency === "EUR").length !== 1) {
    return undefined;
  }
  return { eur: displays[eur]!, fx };
}

const utc = z.iso.datetime({ offset: true });
function consistentDate(activity: Activity, day: string, input: ActivityInput, today: string): boolean {
  const visible = activity.visibleOn;
  if (!visible || !utc.safeParse(visible).success || !/(?:Z|\+00:00)$/.test(visible)) return false;
  // Visibility may precede or follow booking, particularly around midnight.
  // Never derive the booking date from it. The window is in Tallinn time and the
  // booking date in UTC, so the window's first hours carry the day before.
  const visibleDay = todayInTallinn(new Date(visible));
  const fromDay = visibleDay >= input.date_from && visibleDay <= input.date_to ? addUtcDays(input.date_from, -1) : input.date_from;
  return day >= fromDay && day <= input.date_to && day <= today &&
    Math.abs(Date.parse(day) - Date.parse(visible.slice(0, 10))) <= 86_400_000;
}

function consistentCounterparty(title: string, counterparty: string, company: string): boolean {
  const party = normalizeCompanyName(counterparty);
  if (!party || party === normalizeCompanyName(company) || sameCompanyIdentity(counterparty, company) ||
      isWiseCounterpartyName(counterparty)) return false;
  const label = /^[^<>]*<strong>([^<>]+)<\/strong>[^<>]*$/.exec(title);
  return label?.[1] === counterparty;
}

function classify(input: ActivityInput, activity: Activity, index: number, today: string): WiseRow | string {
  const { resource, verified } = activity;
  if (activity.status !== "COMPLETED") return "not_completed";
  if (!resource || !/^[1-9]\d{0,18}$/.test(resource.id)) return "unverified_resource";
  const card = activity.type === "CARD_PAYMENT" && resource.type === "CARD_TRANSACTION";
  if (!card && !(activity.type === "TRANSFER" && resource.type === "TRANSFER")) {
    // Named so the balance difference they leave is explained (no fileless route for either).
    return /ASSET_FEE/.test(activity.type) ? "asset_fee_not_supported"
      : /INTEREST/.test(activity.type) ? "interest_not_supported" : "unsupported_activity";
  }
  const foreign = activity.secondaryAmount === undefined ? undefined : card ? foreignCardSides(input, activity) : undefined;
  if (activity.secondaryAmount !== undefined && !foreign) return "multiple_amounts";
  if (!verified || !(foreign ? verified.foreign_card_payment_settled_in_eur : verified.fee_free_third_party_settled_on_balance)) {
    return "owner_verification_required";
  }
  // The two attestations are exclusive, and the foreign side must match exactly.
  if (foreign ? verified.fee_free_third_party_settled_on_balance || verified.foreign_currency !== foreign.fx.currency ||
        verified.foreign_amount !== foreign.fx.amount
    : verified.foreign_card_payment_settled_in_eur || verified.foreign_currency !== undefined || verified.foreign_amount !== undefined) {
    return "foreign_amount_mismatch";
  }
  if (verified.wise_id !== resource.type + "-" + resource.id) return "resource_mismatch";
  const incoming = input.incomingIds.filter(id => id === activity.id).length;
  const outgoing = input.outgoingIds.filter(id => id === activity.id).length;
  const isIn = verified.direction === "IN";
  if (incoming + outgoing !== 1 || (incoming === 1) !== isIn || (card && isIn)) return "direction_mismatch";
  if (!matchesAmount(foreign?.eur ?? activity.primaryAmount ?? "", verified.direction, verified.amount_eur)) return "amount_mismatch";
  if (!consistentDate(activity, verified.booking_date, input, today)) return "date_mismatch";
  if (!consistentCounterparty(activity.title ?? "", verified.counterparty, input.companyName)) return "counterparty_mismatch";
  if (verified.payroll_recipient_purpose && (card || isIn)) return "payroll_purpose_not_applicable";

  // Preserve Wise CSV identity and direction. Only verified details enter
  // the existing projection. Never copy titles, notes or display markup.
  const amount = Number(verified.amount_eur);
  return {
    rowIndex: index, id: verified.wise_id, direction: verified.direction, status: "COMPLETED",
    createdOn: "", finishedOn: verified.booking_date,
    sourceName: isIn ? verified.counterparty : input.companyName,
    targetName: isIn ? input.companyName : verified.counterparty,
    sourceAmount: amount, targetAmount: amount, sourceCurrency: "EUR", targetCurrency: "EUR",
    sourceFeeAmount: 0, targetFeeAmount: 0, sourceFeeCurrency: "EUR", targetFeeCurrency: "EUR",
    exchangeRate: 1, reference: verified.reference ?? "", note: "", category: "",
    ...(foreign ? { reviewedFx: foreign.fx } : {}),
    ...(verified.not_duplicate_of ? { reviewedNotDuplicateOf: [...verified.not_duplicate_of].sort((a, b) => a - b) } : {}),
    ...(verified.payroll_recipient_purpose ? { reviewedPayrollPurpose: verified.payroll_recipient_purpose } : {}),
  };
}

export function reviewActivity(input: ActivityInput): ActivityReview {
  const parsed = activitySchema.safeParse(input);
  if (!parsed.success || parsed.data.date_from > parsed.data.date_to || !normalizeCompanyName(parsed.data.companyName)) {
    throw new Error("Invalid Wise activity selection");
  }
  const data = parsed.data;
  const { profileId, balanceId, companyName } = data;
  const reviewed: ReviewedActivity = {
    rows: [], profileId, balanceId, companyName,
    digest: approvalDigest({ domain: "wise_activity_selection_v1", data }),
  };
  const held: ActivityReview["held"] = [];
  // A conflicting claim in an otherwise unsupported row also holds its peer.
  const seen = new Map<string, number>();
  const duplicates = new Set<number>();
  // Fold a noncanonical resource key only to detect conflicts. An eligible
  // booking still needs the exact type and canonical numeric ID in classify.
  const resourceKey = (key: string) => "resource:" + key.toUpperCase().replace(/-0+(?=\d+$)/, "-");
  data.activities.forEach(({ id, resource, verified }, index) => {
    const keys = ["activity:" + id];
    if (resource) keys.push(resourceKey(resource.type + "-" + resource.id));
    if (verified) keys.push(resourceKey(verified.wise_id));
    for (const key of new Set(keys)) {
      const first = seen.get(key);
      if (first === undefined) seen.set(key, index);
      else {
        duplicates.add(first);
        duplicates.add(index);
      }
    }
  });
  const today = todayInTallinn();
  data.activities.forEach((activity, index) => {
    const row = duplicates.has(index) ? "duplicate_identity" : classify(data, activity, index, today);
    if (typeof row === "string") held.push({ index, reason: row });
    else reviewed.rows.push(row);
  });
  return { reviewed, held };
}
