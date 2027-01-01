import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Account } from "../types/api.js";
import { DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT, DEFAULT_OTHER_FINANCIAL_INCOME_ACCOUNT } from "../accounting-defaults.js";
import { resolveAccountByName, resolveOtherFinancialIncomeAccount } from "../account-resolution.js";
import { validateAccounts } from "../account-validation.js";
import { batch } from "../annotations.js";
import { storedSourceBindings } from "../file-input-snapshot.js";
import { readFrozenFxOutcomes, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { HttpError } from "../http-client.js";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson } from "../mcp-json.js";
import { stripUndefinedDeep } from "../plan-canonicalization.js";
import type { PlanData, PlanRecord } from "../plan-store.js";
import { toolError } from "../tool-error.js";
import { extractDistributions, isBookableDistribution, type LightyearDistribution } from "../lightyear/distribution-extraction.js";
import { incomeOf, planLightyearDistributions } from "../lightyear/distribution-planner.js";
import { distributionsFingerprint, distributionsReviewCommands } from "../lightyear/distribution-review.js";
import { fxReason } from "../lightyear/fx.js";
import { activityHelp, activitySchema } from "../lightyear/mcp-activity.js";
import { executeLightyearJournals, executionNotes } from "./lightyear-executor.js";
import { pendingDrafts, renderDistributionsPayload, type LightyearDistributionsPayload } from "./lightyear-payloads.js";
import { buildLightyearExecutionPlanInput, LIGHTYEAR_DISTRIBUTION_CREATE_CATEGORY, LIGHTYEAR_DISTRIBUTIONS_PLAN_DOMAIN, lightyearDistributionCommandId } from "./lightyear-plan.js";
import { INLINE_INPUT_LIMIT_NOTE } from "../inline-input-limit.js";
import {
  answerShape, approvedEvidence, consumePlan, executeLocked, fileInputSource, LIGHTYEAR_ACCOUNT_RE, planDrift, planErrorResult, readActivity, readingNotes, readSource,
  runOf, scopeOf, sourceIdentityRecord, stillOpen, unknownTypesWarning, validateProjectedPostings, type LightyearToolContext, type StoredPlan,
} from "./lightyear-support.js";

// Standard-chart fallbacks for Lightyear Interest ("Intressitulu hoiustelt") and
// fund Distribution ("Tulu fondiosakute ümberhindlusest") rows; name-resolved first.
const DEFAULT_INTEREST_INCOME_ACCOUNT = 8400;
const DEFAULT_FUND_DISTRIBUTION_ACCOUNT = 8320;

export function registerLightyearDistributions(server: McpServer, { api, runtimeSafetyContext, deps, bundleRequirement }: LightyearToolContext): void {
  registerTool(server, "book_lightyear_distributions",
    "Create journal entries for Lightyear dividend, interest, and reward distributions, including withheld tax. DRY RUN by default. Income in another currency has the EUR value of its own conversion on the statement, if there is one. Otherwise, and always for USD, it has the ECB reference rate of its day. The rates are part of the reviewed plan. Check for an earlier accrual even when its number matches the receipt. Identify the collection and verify the net after withholding. Missing gross income or tax holds later USD payments." + bundleRequirement,
    {
      file_path: z.string().optional().describe(`AccountStatement path/base64 input. ${INLINE_INPUT_LIMIT_NOTE} Provide exactly one of file_path, file_ref or mcp_activity.`),
      file_ref: z.string().optional().describe("Opaque Lightyear AccountStatement file reference."),
      mcp_activity: activitySchema.optional().describe("Use reconciled listActivity pages through today UTC and lightyear_account. Choose a closed month or a from/through window. Only earlier receipts selected by the parser for late settlement join a window."),
      broker_account: z.number().describe("Broker cash account (e.g. 1120 Lightyear konto)"),
      broker_dimension_id: z.number().optional().describe("Dimension ID for broker account (accounts_dimensions_id)"),
      income_account: z.number().describe("Income account for Dividend rows (dividends from directly-held shares → 8330 'Tulu aktsiatelt ja osadelt'). Fund Distribution rows use fund_distribution_account and Interest rows use interest_account."),
      interest_account: z.number().optional().describe("Account for Interest rows (default: auto-detect 'Intressitulu hoiustelt', standard 8400)."),
      fund_distribution_account: z.number().optional().describe("Account for fund Distribution rows — both Lightyear cash funds (BRICEKSP, ICSUSSDP) alike (default: auto-detect 'Tulu fondiosakute ümberhindlusest' / Income from revaluation of fund units, standard 8320)."),
      reward_account: z.number().optional().describe(`Account for platform rewards/bonuses (default: auto-detect 'Muud finantstulud', standard ${DEFAULT_OTHER_FINANCIAL_INCOME_ACCOUNT}). Rewards are broker fee/campaign income, not securities income.`),
      tax_account: z.number().optional().describe("Withheld tax receivable/expense account (for tax_amount from CSV)"),
      fee_account: z.number().optional().describe(`Platform fee expense account (default ${DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT} Muud finantskulud)`),
      lightyear_account: z.string().regex(LIGHTYEAR_ACCOUNT_RE).optional().describe("Lightyear account id (e.g. EXAMPLE) when the statement's file name does not carry it."),
      ...answerShape,
      dry_run: z.boolean().optional().describe("Preview by default. Execution saves the reading even when no journals are needed. Review and approve the plan first."),
      plan_handle: z.string().optional().describe("Required for dry_run=false. Preview again if supporting journals or confirmed records changed."),
    },
    { ...batch, openWorldHint: true, title: "Book Lightyear Distributions" },
    async ({ file_path, file_ref, mcp_activity, dry_run, plan_handle, ...args }) => {
      const { broker_account, broker_dimension_id, income_account, tax_account, lightyear_account } = args, fee_account = args.fee_account ?? DEFAULT_OTHER_FINANCIAL_EXPENSE_ACCOUNT;
      const { activity, input, failure } = await readActivity(api, runtimeSafetyContext, mcp_activity);
      if (mcp_activity !== undefined && (!activity || !activity.reconciled || !activity.evidence.current_coverage || !lightyear_account || file_path !== undefined || file_ref !== undefined)) {
        return planErrorResult("lightyear_activity_review", (failure ? `${failure.code}: ${failure.reason} ` : "") +
          "For income from MCP pass reconciled pages read through today UTC (booked_through = today), a closed month or a from/through window ending yesterday at the latest, and lightyear_account. Omit files. " + activityHelp);
      }
      const normalizedArgs = stripUndefinedDeep({ ...args, ...(activity ? { mcp_activity: activity.evidence } : {}), fee_account, lightyear_account: lightyear_account?.toUpperCase() }) as PlanRecord;

      const accountsOf = (chart: Account[], rows: readonly LightyearDistribution[]) => {
        const bookable = rows.filter(isBookableDistribution), has = (type: LightyearDistribution["type"]) => bookable.some(row => row.type === type);
        const reward_account = resolveOtherFinancialIncomeAccount(chart, args.reward_account);
        const interest_account = resolveAccountByName(chart, /^intressitulu hoiustelt$/i, DEFAULT_INTEREST_INCOME_ACCOUNT, args.interest_account);
        const fund_distribution_account = resolveAccountByName(chart, /^tulu fondiosakute ümberhindlusest$/i, DEFAULT_FUND_DISTRIBUTION_ACCOUNT, args.fund_distribution_account);
        const needsTax = bookable.some(row => (row.tax_eur ?? 0) > 0), needsFee = bookable.some(row => (row.fee_eur ?? 0) > 0);
        if (!bookable.length) return { reward_account, interest_account, fund_distribution_account, needsTax, errors: [] };
        const errors = validateAccounts(chart, [
          { id: broker_account, label: "Broker account", rejectEquity: true },
          { id: income_account, label: "Income account", rejectEquity: true },
          ...((has("Interest") || args.interest_account !== undefined) ? [{ id: interest_account, label: "Interest account", rejectEquity: true }] : []),
          ...((has("Distribution") || args.fund_distribution_account !== undefined) ? [{ id: fund_distribution_account, label: "Fund distribution account", rejectEquity: true }] : []),
          ...((has("Reward") || args.reward_account !== undefined) ? [{ id: reward_account, label: "Reward account", rejectEquity: true }] : []),
          ...(tax_account !== undefined ? [{ id: tax_account, label: "Tax account", rejectEquity: true }] : []),
          ...((needsFee || args.fee_account !== undefined) ? [{ id: fee_account, label: "Fee account", rejectEquity: true }] : []),
        ]);
        const income = [income_account, ...(has("Interest") ? [interest_account] : []), ...(has("Distribution") ? [fund_distribution_account] : []), ...(has("Reward") ? [reward_account] : [])];
        const deductions = [...(needsTax && tax_account !== undefined ? [tax_account] : []), ...(needsFee ? [fee_account] : [])];
        if (income.includes(broker_account) || deductions.includes(broker_account) || deductions.some(id => income.includes(id))) {
          errors.push("Choose separate accounts for broker cash, distribution income and tax or fees.");
        }
        return { reward_account, interest_account, fund_distribution_account, needsTax, errors };
      };

      /** The same for the preview and the execute, which passes the approved sources and rates. */
      const build = async (binding?: unknown, frozen?: FrozenFxOutcomes) => {
        const source = await readSource({ runtimeSafetyContext, ...(activity && input ? { activity, input } : {}), file: activity ? {} : fileInputSource(file_path, file_ref), ...(file_path === undefined ? {} : { file_path }), binding, ...(lightyear_account === undefined ? {} : { lightyear_account }), ...(args.statement_exported_on === undefined ? {} : { exported_on: args.statement_exported_on }) });
        if ("error" in source) return source;
        let scope;
        try { scope = await scopeOf(api, source.account, broker_account, broker_dimension_id); }
        catch (error) {
          if (!(error instanceof HttpError)) throw error;
          return { error: planErrorResult("lightyear_history_unavailable", "Cannot read the broker account and its dimensions. Retry before booking.") };
        }
        const run = await runOf({ api, source, scope, answers: args, ...(frozen ? { frozen } : {}), ...(deps.ecb ? { ecb: deps.ecb } : {}) });
        if ("error" in run) return run;
        const income = await incomeOf(run, source.period, deps.ecb, frozen);
        // Income of the last days is shown, never booked.
        const recent = new Map(activity?.perTradeHeld.map(row => [row.reference, row.reason]));
        const held = activity ? extractDistributions(activity.rows, new Set()).distributions.filter(row => recent.has(row.reference))
          .map(row => ({ ...row, gross_eur: null, net_eur: null, tax_eur: null, fee_eur: null, fx_provenance: null, fx_review_reason: { ...fxReason("lightyear_mcp_unsupported"), message: recent.get(row.reference)! } })) : [];
        const distributions = [...income.distributions, ...held], chart = run.chart;
        const { needsTax, errors, ...resolved } = accountsOf(chart, distributions);
        if (errors.length) return { error: toolError({ error: "Account validation failed", details: errors }) };
        if (!tax_account && needsTax) return { error: toolError({ error: "tax_account is required when distributions include withheld tax", hint: "Provide tax_account so tax_amount can be booked separately for Lightyear distributions." }) };
        const conversions = distributions.flatMap(row => row.fx_provenance?.source === "statement_conversion" ? [row.fx_provenance.conversion_reference] : []);
        const projection = planLightyearDistributions({
          run, distributions, accounts: { broker_account, ...(broker_dimension_id === undefined ? {} : { broker_dimension_id }), income_account, ...resolved, ...(tax_account === undefined ? {} : { tax_account }), fee_account },
          warnings: [...income.warnings, ...readingNotes(run, source, activity?.rows ?? source.rows, activity ? "9999-12-31" : run.covered), ...unknownTypesWarning(source.rows),
            ...(held.length ? [`${held.length} recent income row(s) are held (lightyear_mcp_unsupported): an earlier movement may still appear. Book them later.`] : [])],
        });
        projection.warnings.push(...stillOpen(run, projection.replay, new Set([...distributions.map(row => row.reference), ...conversions])));
        const wrong = await validateProjectedPostings(api, chart, projection.commands);
        if (wrong.length) return { error: toolError({ error: "Account validation failed", details: wrong }) };
        return {
          source, run, projection, resolved, fxOutcomes: income.fxOutcomes, fingerprint: distributionsFingerprint(projection, { ...normalizedArgs, ...approvedEvidence(run) }),
          pendingDuplicates: pendingDrafts(run.coverage, new Set(projection.duplicates.map(row => row.reference))),
        };
      };
      const answer = (payload: LightyearDistributionsPayload) => ({ content: [{ type: "text" as const, text: toMcpJson(payload) }] });
      const execute = (plan?: StoredPlan) => executeLocked(api, async () => {
        const built = plan ? await build(storedSourceBindings(plan.privatePayload)[0], readFrozenFxOutcomes(plan.privatePayload)) : await build(undefined, {});
        if ("error" in built) return built.error;
        const { source, run, projection, fingerprint, pendingDuplicates } = built;
        if (projection.distributionsInOrder.some(row => row.fx_review_reason?.code === "fx_rate_unbound" && !projection.booked.has(row.reference))) {
          return planErrorResult(plan ? "plan_drift" : "plan_handle_required", "fx_rate_unbound: this income needs the rates approved in a reviewed plan. Make a new preview.");
        }
        const drift = plan ? planDrift(plan, source.snapshot ? [source.snapshot] : [], fingerprint) : undefined;
        if (drift) return drift;
        if (!plan) return planErrorResult("plan_handle_required", "Preview again and use its plan_handle to save the reading, even when there are no new journals.");
        const execution = await executeLightyearJournals({
          api, run, commands: projection.commands, commandId: lightyearDistributionCommandId, category: LIGHTYEAR_DISTRIBUTION_CREATE_CATEGORY, tool: "book_lightyear_distributions",
          auditDetails: command => ({ effective_date: command.date, ...command.sourceFields, postings: command.postings.map(posting => ({ ...posting })) }),
        });
        return answer(renderDistributionsPayload({ mode: "EXECUTED", projection, pendingDuplicates, notes: executionNotes(execution.executionReport), createdByIndex: execution.createdByIndex, ...(plan ? { executionReport: execution.executionReport } : {}) }));
      });

      if (dry_run === false && plan_handle) {
        const { plan, error } = consumePlan(runtimeSafetyContext, LIGHTYEAR_DISTRIBUTIONS_PLAN_DOMAIN, plan_handle, normalizedArgs);
        return error ?? execute(plan);
      }
      if (dry_run === false) return execute();
      const built = await build();
      if ("error" in built) return built.error;
      const { source, projection } = built;
      if (projection.reviewRequired && !projection.commands.length && !projection.ownEntries && !built.run.coverage.answers.length && !built.run.resolvedWrites.size) {
        return answer(renderDistributionsPayload({ mode: "DRY_RUN", projection, pendingDuplicates: built.pendingDuplicates }));
      }
      // Even an empty reading can change which movements are known.
      const planHandle = runtimeSafetyContext.planStore.issue(LIGHTYEAR_DISTRIBUTIONS_PLAN_DOMAIN, buildLightyearExecutionPlanInput({
        normalizedArgs,
        sourceIdentities: source.snapshot ? [sourceIdentityRecord(source.snapshot)] : [],
        privateExtras: { source_paths: source.bound ? [source.bound] : [], fx_outcomes: built.fxOutcomes as unknown as PlanData },
        liveSnapshot: { income_account, ...built.resolved, ...(tax_account !== undefined ? { tax_account } : {}) },
        reviewCommands: distributionsReviewCommands(projection),
        fingerprint: built.fingerprint,
        counts: {
          total_distributions: projection.totalDistributions, bookable_distributions: projection.bookableCount, review_required: projection.reviewRequired,
          new_entries: projection.commands.length, duplicates_skipped: projection.duplicates.length,
        },
        totals: { command_count: projection.commands.length },
        exclusions: projection.duplicates.map(row => stripUndefinedDeep({ reference: row.reference, ticker: row.ticker, date: row.date })),
        reviews: projection.manualResults.map(row => stripUndefinedDeep({ reference: row.reference as PlanData, review_reason: ((row.review_reason as { code?: string } | null)?.code ?? null) as PlanData })),
      }));
      return answer(renderDistributionsPayload({ mode: "DRY_RUN", projection, pendingDuplicates: built.pendingDuplicates, planHandle }));
    });
}
