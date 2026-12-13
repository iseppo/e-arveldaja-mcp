import { createHmac, randomBytes } from "node:crypto";
import { UNTRUSTED_OCR_END_PREFIX, UNTRUSTED_OCR_START_PREFIX } from "../mcp-json.js";
import type {
  FeeCreateCommand, InterAccountCommand, MainCreateCommand, TransactionCreatePayload,
  WiseCommandBase, WiseCommandFx, WiseImportCommand,
} from "./types.js";

// Only seeds the display nonce. Never fed into the byte-stable approval digest.
const WISE_COMMAND_PROJECTION_SECRET = randomBytes(32);

function projectUntrustedCommandText(
  command: WiseImportCommand,
  field: string,
  text: string | null | undefined,
): string | null | undefined {
  if (text === undefined || text === null || text === "") return text;
  const nonce = createHmac("sha256", WISE_COMMAND_PROJECTION_SECRET)
    .update(`${command.identity_hash}\0${field}\0${text}`)
    .digest("hex")
    .slice(0, 32);
  return `${UNTRUSTED_OCR_START_PREFIX}${nonce}>>\n${text}\n${UNTRUSTED_OCR_END_PREFIX}${nonce}>>`;
}

/** The review projection of a command's create payload: free text sandbox-wrapped (null stays null). */
export type WiseProjectedCreatePayload = Pick<
  TransactionCreatePayload,
  "accounts_dimensions_id" | "type" | "amount" | "cl_currencies_id" | "currency_rate" | "date" | "clients_id"
> & {
  bank_account_name?: string | null;
  ref_number?: string | null;
  description?: string | null;
};

/**
 * A compiled command as the dry run / execute envelope lists it (execution.commands).
 * The action-specific fields are optional: `action` is not narrowed in the projection,
 * so the type is flat rather than discriminated. main_create carries create_payload;
 * fee_create_and_confirm adds the posting/client fields and confirmation_distribution;
 * inter_account carries the counterpart/flow/ownership fields and no create_payload.
 */
export type WiseProjectedCommand = Pick<
  WiseCommandBase,
  | "date" | "row_key" | "identity_hash" | "wise_id" | "transaction_type" | "source_direction" | "booked_amount" | "booked_currency"
  | "source_amount" | "source_currency" | "target_amount" | "target_currency" | "exchange_rate" | "exchange_rate_orientation"
  | "wise_dimension_id" | "depends_on"
> & {
  action: WiseImportCommand["action"];
  create_payload?: WiseProjectedCreatePayload;
  posting_account_id?: number;
  posting_dimension_id?: number;
  wise_client_id?: number;
  confirmation_distribution?: FeeCreateCommand["confirmation_distribution"] | InterAccountCommand["confirmation_distribution"];
  fx?: WiseCommandFx;
} & Partial<Pick<
  InterAccountCommand,
  "counterpart_dimension_id" | "flow_source_dimension_id" | "flow_target_dimension_id" | "ownership_basis" | "client_update"
>>;

function projectTransactionCreatePayload(command: MainCreateCommand | FeeCreateCommand): WiseProjectedCreatePayload {
  const payload = command.create_payload;
  return {
    accounts_dimensions_id: payload.accounts_dimensions_id,
    type: payload.type,
    amount: payload.amount,
    cl_currencies_id: payload.cl_currencies_id,
    ...(payload.currency_rate !== undefined ? { currency_rate: payload.currency_rate } : {}),
    date: payload.date,
    ...(payload.bank_account_name !== undefined
      ? { bank_account_name: projectUntrustedCommandText(command, "bank_account_name", payload.bank_account_name) }
      : {}),
    ...(payload.ref_number !== undefined
      ? { ref_number: projectUntrustedCommandText(command, "ref_number", payload.ref_number) }
      : {}),
    ...(payload.description !== undefined
      ? { description: projectUntrustedCommandText(command, "description", payload.description) }
      : {}),
    ...(payload.clients_id !== undefined ? { clients_id: payload.clients_id } : {}),
  };
}

export function projectWiseCommand(command: WiseImportCommand): WiseProjectedCommand {
  const common = {
    action: command.action,
    date: command.date,
    row_key: command.row_key,
    identity_hash: command.identity_hash,
    // Validated at preflight (WISE_ID_REGEX) plus server-built FEE:/leg
    // affixes: an identifier, emitted raw like every other Wise id.
    wise_id: command.wise_id,
    transaction_type: command.transaction_type,
    source_direction: command.source_direction,
    booked_amount: command.booked_amount,
    booked_currency: command.booked_currency,
    source_amount: command.source_amount,
    source_currency: command.source_currency,
    target_amount: command.target_amount,
    target_currency: command.target_currency,
    exchange_rate: command.exchange_rate,
    exchange_rate_orientation: command.exchange_rate_orientation,
    wise_dimension_id: command.wise_dimension_id,
    depends_on: command.depends_on,
  };
  switch (command.action) {
    case "main_create":
      return {
        ...common,
        create_payload: projectTransactionCreatePayload(command),
        ...(command.fx !== undefined ? { fx: command.fx } : {}),
      };
    case "fee_create_and_confirm":
      return {
        ...common,
        posting_account_id: command.posting_account_id,
        posting_dimension_id: command.posting_dimension_id,
        wise_client_id: command.wise_client_id,
        create_payload: projectTransactionCreatePayload(command),
        confirmation_distribution: command.confirmation_distribution,
        ...(command.fx !== undefined ? { fx: command.fx } : {}),
      };
    case "inter_account":
      return {
        ...common,
        counterpart_dimension_id: command.counterpart_dimension_id,
        flow_source_dimension_id: command.flow_source_dimension_id,
        flow_target_dimension_id: command.flow_target_dimension_id,
        posting_account_id: command.posting_account_id,
        posting_dimension_id: command.posting_dimension_id,
        ownership_basis: command.ownership_basis,
        client_update: command.client_update,
        confirmation_distribution: command.confirmation_distribution,
      };
  }
}
