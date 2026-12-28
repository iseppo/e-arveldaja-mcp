import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { basename, dirname, isAbsolute, join } from "node:path";
import { assertRuntimeSafetyContext, type RuntimeSafetyContext } from "../runtime-safety-context.js";
import { FILE_REFERENCE_OPERATIONS, FileReferenceStoreError, MAX_ACTIVE_FILE_REFERENCES } from "../file-reference-store.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { toolError } from "../tool-error.js";
import { getToolExposureConfig, type ToolExposureConfig } from "../config.js";
import { isGranularTool } from "../tool-catalog.js";
import { readOnly, batch } from "../annotations.js";
import { type ApiContext, jsonObjectOrArrayInput, coerceId } from "./crud/shared.js";
import { loadOwnCompanyIdentity } from "../receipts/own-company-read.js";
import { remapHiddenGranularWorkflowResult } from "../workflow-response.js";
import {
  RECEIPT_BATCH_EXECUTION_MODES,
  type ReceiptApprovedManifestEntry,
  type ReceiptBatchExecutionMode,
  type ReceiptFileInfo,
} from "./receipt-inbox-types.js";
import {
  scanReceiptFolderInternal,
  validateReceiptFolderPath,
  type ReceiptDirectoryAccessOptions,
} from "./receipt-inbox-files.js";
import { sanitizeReceiptResultForOutput } from "./receipt-inbox-output.js";
import {
  createReceiptBatchOperations,
  resolveReceiptBatchExecutionMode,
} from "../receipts/batch-operations.js";
import {
  receiptApprovedManifestRequiredError,
  renderReceiptBatchCompact,
  renderReceiptBatchFull,
  type ReceiptBatchCompactInput,
  type ReceiptBatchDetail,
  type ReceiptBatchFileRefProjection,
  type ReceiptBatchFullPayload,
} from "../receipts/presenter.js";
import { createClassificationOperations } from "../receipts/classification-operations.js";
import {
  renderApplyClassificationsCompact,
  renderApplyClassificationsFull,
  renderClassificationAnalysisCompact,
  renderUnmatchedAnalysisFull,
} from "../receipts/classification-presenter.js";
import { currentToolProfile, isGuidedProfile } from "../tool-profile.js";

// H15: the exact SHA-256 manifest a dry-run returned. Binding create/confirm to
// it lets prepareReceiptBatchSnapshot reject a folder that changed since the
// operator approved the preview, before any API mutation.
const directManifestEntrySchema = z.object({
  relative_path: z.string().min(1).refine(value => !value.includes("/") && !value.includes("\\")),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const referencedManifestEntrySchema = z.object({
  file_ref: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  display_name: z.string().optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const manifestSchema = z.array(z.union([
  directManifestEntrySchema,
  referencedManifestEntrySchema,
]));

type ReceiptManifestInputEntry = z.infer<typeof manifestSchema>[number];

// ---------------------------------------------------------------------------
// Tool registrations
// ---------------------------------------------------------------------------

export function registerReceiptInboxTools(
  server: McpServer,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  exposure: ToolExposureConfig = getToolExposureConfig(),
  receiptDirectoryAccess: Omit<ReceiptDirectoryAccessOptions, "expectedCanonicalPath"> = {},
): void {
  assertRuntimeSafetyContext(runtimeSafetyContext);
  // Typed receipt batch + classification operations. Every batch and classify
  // tool is a thin adapter over one of these facades + its presenter; there is
  // no serialized-MCP delegation (no invokeCapturedTool / parseMcpResponse /
  // handlers registry) anymore.
  const operations = createReceiptBatchOperations(api, runtimeSafetyContext);
  // wrapUntrustedOcr is injected so the classification operation module never
  // imports it: the operation returns unwrapped data, and the only OCR-origin
  // error fragment it must sandbox in a note goes through this adapter-owned wrap.
  const classificationOperations = createClassificationOperations(api, runtimeSafetyContext, wrapUntrustedOcr);

  /**
   * #13: the folder reference a reviewed plan bound (`source_paths[0]`). An
   * expired ref, or one the store purged since (it then reads as invalid), is
   * replaced by the bound path ONLY when the presented ref is byte-equal to the
   * bound one; scope, operation and kind mismatches never fall back. The live,
   * in-scope plan (`boundSourcePath`) proves connection and TTL; the later
   * consume re-checks it and the manifest digests prove the bytes.
   */
  function resolveFolderReference(fileRef: string, binding: unknown): string {
    try {
      return runtimeSafetyContext.fileReferenceStore.resolve(fileRef, {
        kind: "directory",
        operation: FILE_REFERENCE_OPERATIONS.receipt,
      });
    } catch (error) {
      const bound = typeof binding === "object" && binding !== null && !Array.isArray(binding)
        ? binding as Record<string, unknown>
        : undefined;
      if (
        error instanceof FileReferenceStoreError &&
        (error.code === "file_reference_expired" || error.code === "file_reference_invalid") &&
        bound !== undefined && bound.file_ref === fileRef && bound.kind === "directory" &&
        bound.operation === FILE_REFERENCE_OPERATIONS.receipt &&
        typeof bound.canonical_path === "string" && isAbsolute(bound.canonical_path)
      ) {
        return bound.canonical_path;
      }
      throw error;
    }
  }

  async function resolveReceiptFolder(folderPath?: string, fileRef?: string, binding?: unknown): Promise<{
    path: string;
    expectedCanonicalPath?: string;
    /** Dry run of a folder reference: what the plan binds privately for execute. */
    sourceBinding?: { readonly [key: string]: string };
    revalidateAtPointOfUse(): Promise<string>;
  }> {
    const hasPath = folderPath !== undefined;
    const hasReference = fileRef !== undefined;
    if (hasPath === hasReference) throw new FileReferenceStoreError("file_reference_data_invalid");
    if (hasPath && (typeof folderPath !== "string" || folderPath.length === 0)) {
      throw new FileReferenceStoreError("file_reference_data_invalid");
    }
    if (hasReference && (typeof fileRef !== "string" || fileRef.length === 0)) {
      throw new FileReferenceStoreError("file_reference_data_invalid");
    }
    const selected = hasReference ? resolveFolderReference(fileRef!, binding) : folderPath!;
    const validated = await validateReceiptFolderPath(selected);
    if (hasReference && validated !== selected) {
      throw new FileReferenceStoreError("file_reference_path_changed");
    }
    return {
      path: validated,
      ...(hasReference
        ? {
            expectedCanonicalPath: selected,
            sourceBinding: { file_ref: fileRef!, operation: FILE_REFERENCE_OPERATIONS.receipt, kind: "directory", canonical_path: selected },
          }
        : {}),
      async revalidateAtPointOfUse() {
        const current = hasReference ? resolveFolderReference(fileRef!, binding) : folderPath!;
        const currentValidated = await validateReceiptFolderPath(current);
        if (hasReference && (current !== selected || currentValidated !== selected)) {
          throw new FileReferenceStoreError("file_reference_path_changed");
        }
        return currentValidated;
      },
    };
  }

  function directoryAccessOptions(expectedCanonicalPath?: string): ReceiptDirectoryAccessOptions {
    return {
      ...receiptDirectoryAccess,
      ...(expectedCanonicalPath !== undefined ? { expectedCanonicalPath } : {}),
    };
  }

  /**
   * A PER-FILE reference is a convenience for the follow-up call — never the
   * record of what happened. The store is capacity-bounded and deliberately
   * throws instead of evicting, so a live approval reference is never silently
   * invalidated; but one reference is minted per file, so a folder larger than
   * the cap exhausts it. `publicReceiptFile` and `publicReceiptManifest` run
   * AFTER the create mutation, so letting that throw would replace the report of
   * which invoices were created with an exception — the operator's only record,
   * lost. Degrade to "this file has no reference" instead, and only for the
   * capacity case: a malformed path is a bug and must still surface.
   */
  function issueReceiptFileRef(canonicalPath: string, expectedSha256?: string): string | undefined {
    try {
      return runtimeSafetyContext.fileReferenceStore.issue({
        canonicalPath,
        kind: "file",
        operation: FILE_REFERENCE_OPERATIONS.receipt,
        expectedSha256,
      }, { refreshNearExpiry: true });
    } catch (error) {
      if (error instanceof FileReferenceStoreError && error.code === "file_reference_capacity_exceeded") {
        return undefined;
      }
      throw error;
    }
  }

  function publicReceiptScan(scan: Awaited<ReturnType<typeof scanReceiptFolderInternal>>, fileRef: string) {
    let referencesUnavailable = 0;
    const files = scan.files.map(({ name, path, ...metadata }) => {
      const ref = issueReceiptFileRef(path);
      if (ref === undefined) referencesUnavailable += 1;
      return {
        ...metadata,
        display_name: sandboxExternalText(name),
        display_path: sandboxExternalText(path),
        ...(ref !== undefined ? { file_ref: ref } : {}),
      };
    });
    return {
      folder_path: sandboxExternalText(scan.folder_path),
      file_ref: fileRef,
      total_candidates: scan.total_candidates,
      files,
      // Unlike the post-mutation projections, a scan runs before anything is
      // written, so a silently unactionable row here is just a confusing list.
      // Say how many and why rather than letting the operator discover it by
      // reaching for a file_ref that is not there.
      ...(referencesUnavailable > 0
        ? {
            file_references_unavailable: referencesUnavailable,
            file_references_note: `${referencesUnavailable} file(s) could not be given a file_ref: the reference store is at capacity (${MAX_ACTIVE_FILE_REFERENCES} active). Process this folder in smaller batches, or address the listed files by folder_path.`,
          }
        : {}),
      skipped: scan.skipped.map(({ name, reason }) => ({
        display_name: sandboxExternalText(name),
        display_reason: sandboxExternalText(reason),
      })),
    };
  }

  function publicReceiptFile(file: ReceiptFileInfo, expectedSha256?: string): Record<string, unknown> {
    const { name, path, ...metadata } = file;
    const ref = issueReceiptFileRef(path, expectedSha256);
    return {
      ...metadata,
      display_name: sandboxExternalText(name),
      display_path: sandboxExternalText(path),
      ...(ref !== undefined ? { file_ref: ref } : { file_reference_capacity_exceeded: true }),
    };
  }

  function publicReceiptManifest(files: ReadonlyArray<{ file: ReceiptFileInfo; sha256: string }>, reviewedFile: (file: ReceiptFileInfo) => Record<string, unknown>) {
    return files.map(({ file, sha256 }) => {
      const ref = reviewedFile(file).file_ref;
      return {
        ...(ref !== undefined ? { file_ref: ref } : {}),
        display_name: sandboxExternalText(file.name),
        sha256,
      };
    });
  }

  function publicReceiptSkipped(scan: { skipped: Array<{ name: string; reason: string }> }) {
    return scan.skipped.map(({ name, reason }) => ({
      display_name: sandboxExternalText(name),
      display_reason: sandboxExternalText(reason),
    }));
  }

  function normalizeApprovedReceiptManifest(
    entries: readonly ReceiptManifestInputEntry[],
    folderPath: string,
    usesFolderReference: boolean,
  ): ReceiptApprovedManifestEntry[] {
    if (!usesFolderReference) {
      if (entries.some(entry => !("relative_path" in entry))) {
        throw new FileReferenceStoreError("file_reference_data_invalid");
      }
      return entries.map(entry => ({
        relative_path: (entry as z.infer<typeof directManifestEntrySchema>).relative_path,
        sha256: entry.sha256,
      }));
    }

    if (entries.some(entry => !("file_ref" in entry))) {
      throw new FileReferenceStoreError("file_reference_data_invalid");
    }
    return entries.map(entry => {
      const referenced = entry as z.infer<typeof referencedManifestEntrySchema>;
      const { canonicalPath: filePath, expectedSha256 } = runtimeSafetyContext.fileReferenceStore.resolveBound(referenced.file_ref, {
        kind: "file",
        operation: FILE_REFERENCE_OPERATIONS.receipt,
      });
      if (expectedSha256 !== undefined && expectedSha256 !== referenced.sha256) {
        throw new FileReferenceStoreError("file_reference_data_invalid");
      }
      const relativePath = basename(filePath);
      if (dirname(filePath) !== folderPath || join(folderPath, relativePath) !== filePath) {
        throw new FileReferenceStoreError("file_reference_data_invalid");
      }
      return { relative_path: relativePath, sha256: referenced.sha256 };
    });
  }

  function registerCapturedTool<Args extends z.ZodRawShape>(
    name: string,
    description: string,
    paramsSchema: Args,
    annotations: ToolAnnotations,
    cb: (args: z.infer<z.ZodObject<Args>>, extra: unknown) => unknown,
  ): void {
    // Granular constituents stay registered (routed internally by the merged
    // entry points) but only enter tools/list when EARVELDAJA_EXPOSE_GRANULAR_TOOLS=1.
    if (isGranularTool(name) && !exposure.exposeGranularTools) return;
    registerTool(server, name, description, paramsSchema, annotations, cb);
  }

  // Shared batch adapter: resolves the file reference, runs the identity /
  // approved-manifest safety gates (whose ORDER + ownership of the
  // fileReferenceStore stay in the tool layer), invokes the typed operation, and
  // hands the UNWRAPPED result to the presenter. Returns either a byte-identical
  // non-mutating toolError (identity retryable / manifest required) or the FULL
  // envelope object (before toMcpJson). Both process_receipt_batch and the merged
  // receipt_batch non-scan modes route through here — NO invokeCapturedTool /
  // parseMcpResponse round-trip on the batch path anymore.
  // Guided profiles receive the token-lean compact receipt surface; standard/full
  // keep the byte-identical full envelope.
  const useCompactReceipts = (): boolean => isGuidedProfile(currentToolProfile());
  const activeConnectionName = (): string | undefined => {
    try {
      return runtimeSafetyContext.getActiveScope().connectionName;
    } catch {
      return undefined;
    }
  };

  async function runReceiptBatchFull(args: {
    folder_path?: string;
    file_ref?: string;
    accounts_dimensions_id: number;
    execution_mode?: ReceiptBatchExecutionMode;
    execute?: boolean;
    date_from?: string;
    date_to?: string;
    transaction_date_from?: string;
    transaction_date_to?: string;
    approved_manifest?: ReceiptManifestInputEntry[];
    plan_handle?: string;
    detail: ReceiptBatchDetail;
  }): Promise<{ ok: true; fullObj: ReceiptBatchFullPayload; compactInput: ReceiptBatchCompactInput } | { ok: false; error: CallToolResult }> {
    const { mode: executionMode, legacyExecuteCreate } = resolveReceiptBatchExecutionMode(
      args.execute,
      args.execution_mode,
    );
    const dryRun = executionMode === "dry_run";
    // On execute, an expired folder ref may resolve to the path the reviewed plan bound.
    const receiptFolder = await resolveReceiptFolder(
      args.folder_path,
      args.file_ref,
      !dryRun && args.file_ref !== undefined && args.plan_handle !== undefined
        ? runtimeSafetyContext.planStore.boundSourcePath(args.plan_handle, 0)
        : undefined,
    );
    const workflowFolderPath = receiptFolder.path;
    // The active company's name feeds the #22 self-match guard. If invoice_info
    // still fails after the retry, runBatch decides per item: it proceeds only
    // while our registry code derives from our VAT, else it holds every receipt.
    const ownCompanyIdentity = await loadOwnCompanyIdentity(api);
    // H15: creating/confirming without the dry-run manifest is refused so the
    // approved-bytes binding below cannot be bypassed.
    if (!dryRun && args.approved_manifest === undefined) {
      return { ok: false, error: receiptApprovedManifestRequiredError() };
    }
    const pointOfUseFolderPath = await receiptFolder.revalidateAtPointOfUse();
    const normalizedApprovedManifest = dryRun || args.approved_manifest === undefined
      ? undefined
      : normalizeApprovedReceiptManifest(
          args.approved_manifest,
          pointOfUseFolderPath,
          args.file_ref !== undefined,
        );
    const outcome = await operations.runBatch({
      resolvedFolderPath: pointOfUseFolderPath,
      accountsDimensionsId: args.accounts_dimensions_id,
      executionMode,
      legacyExecuteCreate,
      dryRun,
      ...(args.date_from !== undefined ? { dateFrom: args.date_from } : {}),
      ...(args.date_to !== undefined ? { dateTo: args.date_to } : {}),
      ...(args.transaction_date_from !== undefined ? { transactionDateFrom: args.transaction_date_from } : {}),
      ...(args.transaction_date_to !== undefined ? { transactionDateTo: args.transaction_date_to } : {}),
      ...(normalizedApprovedManifest !== undefined ? { approvedManifest: normalizedApprovedManifest } : {}),
      directoryAccessOptions: directoryAccessOptions(receiptFolder.expectedCanonicalPath),
      ...(ownCompanyIdentity.status === "available"
        ? ownCompanyIdentity.invoiceCompanyName !== undefined ? { ownCompanyName: ownCompanyIdentity.invoiceCompanyName } : {}
        : { ownCompanyNameUnavailable: true }),
      ...(args.plan_handle !== undefined ? { planHandle: args.plan_handle } : {}),
      ...(dryRun && receiptFolder.sourceBinding !== undefined ? { sourceBinding: receiptFolder.sourceBinding } : {}),
    });
    if (!outcome.ok) {
      return { ok: false, error: toolError({ error: outcome.error.message, category: outcome.error.code }) };
    }
    const result = outcome.value;
    // Approval of an owner-expense journal starts from the reviewed bytes.
    // Reserve bound references first and reuse them in the manifest, so the
    // same file never costs two slots or loses its binding to an unbound scan.
    const ownerPaths = new Set(result.results.filter(row => row.classification === "owner_paid_expense_reimbursement")
      .map(row => row.file.path));
    const ownerDigests = new Map(result.snapshotFiles.filter(({ file }) => ownerPaths.has(file.path))
      .map(({ file, sha256 }) => [file.path, sha256]));
    const publicFiles = new Map<string, Record<string, unknown>>();
    let atCapacity = false;
    const reviewedFile = (file: ReceiptFileInfo) => {
      const existing = publicFiles.get(file.path);
      if (existing) return existing;
      const projected = publicReceiptFile(file, ownerDigests.get(file.path));
      if (!projected.file_ref) atCapacity = true;
      publicFiles.set(file.path, projected);
      return projected;
    };
    for (const { file } of result.snapshotFiles) if (ownerPaths.has(file.path)) reviewedFile(file);
    const fileRefProjection: ReceiptBatchFileRefProjection | undefined = args.file_ref !== undefined
      ? {
          projectResult: row => ({ ...sanitizeReceiptResultForOutput(row), file: reviewedFile(row.file) }),
          manifest: publicReceiptManifest(result.snapshotFiles, reviewedFile),
          skipped: publicReceiptSkipped(result.scan),
          folderPathOut: sandboxExternalText(result.scan.folder_path),
        }
      : undefined;
    const fullObj = renderReceiptBatchFull({
      result,
      accountsDimensionsId: args.accounts_dimensions_id,
      ...(args.file_ref !== undefined ? { fileRef: args.file_ref } : {}),
      workflowFolderPath,
      ...(args.date_from !== undefined ? { dateFrom: args.date_from } : {}),
      ...(args.date_to !== undefined ? { dateTo: args.date_to } : {}),
      ...(args.transaction_date_from !== undefined ? { transactionDateFrom: args.transaction_date_from } : {}),
      ...(args.transaction_date_to !== undefined ? { transactionDateTo: args.transaction_date_to } : {}),
      ...(fileRefProjection !== undefined ? { fileRefProjection } : {}),
      publicFile: reviewedFile,
      detail: args.detail,
    });
    if (atCapacity) fullObj.file_references_note = "File reference capacity reached. Retain the results of any writes. Wait up to ten minutes and review a smaller selection before continuing with files missing a reference.";
    const compactInput: ReceiptBatchCompactInput = {
      result,
      accountsDimensionsId: args.accounts_dimensions_id,
      executionMode,
      ...(args.file_ref !== undefined ? { fileRef: args.file_ref } : {}),
      // Same reviewed-set artifact the FULL envelope emits (projection.manifest
      // for the file_ref path, result.manifest for a direct folder). The compact
      // DRY_RUN inlines it so the guided dry_run→create flow is self-completable.
      responseManifest: fileRefProjection !== undefined ? fileRefProjection.manifest : result.manifest,
      workflowFolderPath,
      ...(args.date_from !== undefined ? { dateFrom: args.date_from } : {}),
      ...(args.date_to !== undefined ? { dateTo: args.date_to } : {}),
      ...(args.transaction_date_from !== undefined ? { transactionDateFrom: args.transaction_date_from } : {}),
      ...(args.transaction_date_to !== undefined ? { transactionDateTo: args.transaction_date_to } : {}),
      ...((): { connectionName?: string } => {
        const connectionName = activeConnectionName();
        return connectionName !== undefined ? { connectionName } : {};
      })(),
    };
    return { ok: true, fullObj, compactInput };
  }

  // scan_receipt_folder is covered by receipt_batch mode="scan" (which calls
  // scanReceiptFolderInternal directly), so it is granular-gated too.
  registerCapturedTool(
    "scan_receipt_folder",
    "Scan a folder for supported receipt files (PDF, JPG, PNG) without recursing into subfolders. Returns valid file metadata and skipped entries.",
    {
      folder_path: z.string().optional().describe("Folder path to scan. Provide exactly one of folder_path or file_ref."),
      file_ref: z.string().optional().describe("Opaque Accounting Inbox receipt-folder reference."),
      file_types: z.array(z.enum(["pdf", "jpg", "png"])).optional().describe("Optional file type filter"),
      date_from: z.string().optional().describe("Optional file modified-date lower bound (YYYY-MM-DD)"),
      date_to: z.string().optional().describe("Optional file modified-date upper bound (YYYY-MM-DD)"),
    },
    { ...readOnly, openWorldHint: true, title: "Scan Receipt Folder" },
    async ({ folder_path, file_ref, file_types, date_from, date_to }) => {
      const receiptFolder = await resolveReceiptFolder(folder_path, file_ref);
      const resolvedFolderPath = await receiptFolder.revalidateAtPointOfUse();
      const scanOutcome = await operations.scan({
        resolvedFolderPath,
        ...(file_types !== undefined ? { fileTypes: file_types } : {}),
        ...(date_from !== undefined ? { dateFrom: date_from } : {}),
        ...(date_to !== undefined ? { dateTo: date_to } : {}),
        directoryAccessOptions: directoryAccessOptions(receiptFolder.expectedCanonicalPath),
      });
      const result = scanOutcome.ok ? scanOutcome.value : undefined;
      return {
        content: [{
          type: "text",
          text: toMcpJson(file_ref !== undefined && result !== undefined
            ? publicReceiptScan(result, file_ref)
            : result),
        }],
      };
    },
  );

  registerCapturedTool(
    "process_receipt_batch",
    "Process receipt PDFs/images from a folder. DRY RUN by default. Returns OCR/extraction review data. Use execution_mode='create' to create/upload PROJECT invoices, or create_and_confirm only after explicit approval.",
    {
      folder_path: z.string().optional().describe("Folder path with receipts. Provide exactly one of folder_path or file_ref."),
      file_ref: z.string().optional().describe("Opaque Accounting Inbox receipt-folder reference."),
      accounts_dimensions_id: coerceId.describe("Bank account dimension ID used when matching bank transactions"),
      execution_mode: z.enum(RECEIPT_BATCH_EXECUTION_MODES).optional().describe("Execution phase: dry_run (default), create (create/upload PROJECT invoices only), or create_and_confirm (create, upload, confirm, and exact-match bank transactions after explicit approval)"),
      execute: z.boolean().optional().describe("Deprecated boolean alias for execution_mode."),
      date_from: z.string().optional().describe("Optional receipt file modified-date lower bound (YYYY-MM-DD). Filters which receipt FILES are scanned; does not affect bank transactions."),
      date_to: z.string().optional().describe("Optional receipt file modified-date upper bound (YYYY-MM-DD). Filters which receipt FILES are scanned; does not affect bank transactions."),
      transaction_date_from: z.string().optional().describe("Optional bank accounting-date lower bound for auto-matching (YYYY-MM-DD). Independent of the receipt file date_from."),
      transaction_date_to: z.string().optional().describe("Optional bank accounting-date upper bound for auto-matching (YYYY-MM-DD). Independent of the receipt file date_to."),
      approved_manifest: manifestSchema.optional().describe("Exact manifest returned by dry_run; required for create/create_and_confirm."),
      plan_handle: z.string().optional().describe("Consume-once handle returned by dry_run (plan_handles.create / .create_and_confirm). REQUIRED for create/create_and_confirm."),
    },
    { ...batch, openWorldHint: true, title: "Process Receipt Batch" },
    async ({ folder_path, file_ref, accounts_dimensions_id, execution_mode, execute, date_from, date_to, transaction_date_from, transaction_date_to, approved_manifest, plan_handle }) => {
      const outcome = await runReceiptBatchFull({
        ...(folder_path !== undefined ? { folder_path } : {}),
        ...(file_ref !== undefined ? { file_ref } : {}),
        accounts_dimensions_id,
        ...(execution_mode !== undefined ? { execution_mode: execution_mode as ReceiptBatchExecutionMode } : {}),
        ...(execute !== undefined ? { execute } : {}),
        ...(date_from !== undefined ? { date_from } : {}),
        ...(date_to !== undefined ? { date_to } : {}),
        ...(transaction_date_from !== undefined ? { transaction_date_from } : {}),
        ...(transaction_date_to !== undefined ? { transaction_date_to } : {}),
        ...(approved_manifest !== undefined ? { approved_manifest: approved_manifest as ReceiptManifestInputEntry[] } : {}),
        ...(plan_handle !== undefined ? { plan_handle } : {}),
        detail: "full",
      });
      if (!outcome.ok) return outcome.error;
      return {
        content: [{
          type: "text",
          text: toMcpJson(outcome.fullObj),
        }],
      };
    },
  );

  registerTool(server,
    "receipt_batch",
    "Merged receipt batch. scan inspects files; dry_run previews; create/create_and_confirm require explicit approval.",
    {
      mode: z.enum(["scan", "dry_run", "create", "create_and_confirm"]).optional().describe("Workflow phase to run. Defaults to scan."),
      folder_path: z.string().optional().describe("Folder path with receipts. Provide exactly one of folder_path or file_ref."),
      file_ref: z.string().optional().describe("Opaque Accounting Inbox receipt-folder reference."),
      accounts_dimensions_id: coerceId.optional().describe("Bank account dimension ID used when matching bank transactions. Required except in scan mode."),
      date_from: z.string().optional().describe("Optional receipt file modified-date lower bound (YYYY-MM-DD). Filters which receipt FILES are scanned; does not affect bank transactions."),
      date_to: z.string().optional().describe("Optional receipt file modified-date upper bound (YYYY-MM-DD). Filters which receipt FILES are scanned; does not affect bank transactions."),
      transaction_date_from: z.string().optional().describe("Optional bank accounting-date lower bound for auto-matching (YYYY-MM-DD). Independent of the receipt file date_from."),
      transaction_date_to: z.string().optional().describe("Optional bank accounting-date upper bound for auto-matching (YYYY-MM-DD). Independent of the receipt file date_to."),
      file_types: z.array(z.enum(["pdf", "jpg", "png"])).optional().describe("Optional file type filter for scan mode"),
      approved_manifest: manifestSchema.optional().describe("Exact manifest returned by dry_run; required for create/create_and_confirm."),
      plan_handle: z.string().optional().describe("Consume-once handle from dry_run (plan_handles.create / .create_and_confirm). REQUIRED for create/create_and_confirm."),
      detail: z.enum(["compact", "full"]).optional().describe("Per-file results detail. Default compact omits the OCR raw_text and field_provenance; full keeps them."),
    },
    { ...batch, openWorldHint: true, title: "Receipt Batch" },
    async ({ mode, folder_path, file_ref, accounts_dimensions_id, date_from, date_to, transaction_date_from, transaction_date_to, file_types, approved_manifest, plan_handle, detail }) => {
      const selectedMode = mode ?? "scan";
      let delegatedTool: string;
      let delegatedArgs: Record<string, unknown>;
      let result: unknown;

      if (selectedMode === "scan") {
        const receiptFolder = await resolveReceiptFolder(folder_path, file_ref);
        const resolvedFolderPath = await receiptFolder.revalidateAtPointOfUse();
        delegatedTool = "scan_receipt_folder";
        delegatedArgs = {
          ...(file_ref !== undefined ? { file_ref } : { folder_path: resolvedFolderPath }),
          ...(file_types !== undefined ? { file_types } : {}),
          ...(date_from !== undefined ? { date_from } : {}),
          ...(date_to !== undefined ? { date_to } : {}),
        };
        const scanOutcome = await operations.scan({
          resolvedFolderPath,
          ...(file_types !== undefined ? { fileTypes: file_types } : {}),
          ...(date_from !== undefined ? { dateFrom: date_from } : {}),
          ...(date_to !== undefined ? { dateTo: date_to } : {}),
          directoryAccessOptions: directoryAccessOptions(receiptFolder.expectedCanonicalPath),
        });
        const scan = scanOutcome.ok ? scanOutcome.value : undefined;
        result = file_ref !== undefined && scan !== undefined
          ? publicReceiptScan(scan, file_ref)
          : scan;
      } else {
        if (accounts_dimensions_id === undefined) {
          throw new Error("accounts_dimensions_id is required when mode is dry_run, create, or create_and_confirm");
        }
        // H15: create/create_and_confirm must carry the exact manifest a dry_run
        // returned so the snapshot layer can reject a folder that changed. This
        // pre-check keeps the merged path's ordering: a missing manifest is
        // refused BEFORE any own-company identity load (the operation would run
        // the identity gate first).
        if (selectedMode !== "dry_run" && approved_manifest === undefined) {
          return toolError({ category: "approved_manifest_required", error: "approved_manifest is required for receipt mutation" });
        }
        delegatedTool = "process_receipt_batch";
        delegatedArgs = {
          ...(file_ref !== undefined ? { file_ref } : { folder_path }),
          accounts_dimensions_id,
          execution_mode: selectedMode,
          ...(date_from !== undefined ? { date_from } : {}),
          ...(date_to !== undefined ? { date_to } : {}),
          ...(transaction_date_from !== undefined ? { transaction_date_from } : {}),
          ...(transaction_date_to !== undefined ? { transaction_date_to } : {}),
          ...(approved_manifest !== undefined ? { approved_manifest } : {}),
          ...(plan_handle !== undefined ? { plan_handle } : {}),
        };
        // Call the typed operation + presenter DIRECTLY — no invokeCapturedTool /
        // parseMcpResponse round-trip. The full envelope object the granular
        // process_receipt_batch tool would have produced is built here and reused
        // as `result` below (byte-identical to the former delegated payload).
        const batch = await runReceiptBatchFull({
          ...(folder_path !== undefined ? { folder_path } : {}),
          ...(file_ref !== undefined ? { file_ref } : {}),
          accounts_dimensions_id,
          execution_mode: selectedMode,
          ...(date_from !== undefined ? { date_from } : {}),
          ...(date_to !== undefined ? { date_to } : {}),
          ...(transaction_date_from !== undefined ? { transaction_date_from } : {}),
          ...(transaction_date_to !== undefined ? { transaction_date_to } : {}),
          ...(approved_manifest !== undefined ? { approved_manifest: approved_manifest as ReceiptManifestInputEntry[] } : {}),
          ...(plan_handle !== undefined ? { plan_handle } : {}),
          detail: detail ?? "compact",
        });
        if (!batch.ok) return batch.error;
        // Guided profiles get the token-lean compact summary as the delegated
        // result; standard/full keep the byte-identical full envelope.
        result = useCompactReceipts()
          ? {
              ...renderReceiptBatchCompact(batch.compactInput),
              ...(batch.fullObj.file_references_note ? { file_references_note: batch.fullObj.file_references_note } : {}),
            }
          : batch.fullObj;
      }

      const publicDelegatedArgs = file_ref !== undefined && approved_manifest !== undefined
        ? {
            ...delegatedArgs,
            approved_manifest: Array.isArray((result as Record<string, unknown>)?.approved_manifest)
              ? (result as Record<string, unknown>).approved_manifest
              : approved_manifest.map(entry => "file_ref" in entry
                  ? { file_ref: entry.file_ref, sha256: entry.sha256 }
                  : entry),
          }
        : delegatedArgs;

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            recommended_entry_point: "receipt_batch",
            mode: selectedMode,
            delegated_tool: delegatedTool,
            delegated_args: publicDelegatedArgs,
            result: remapHiddenGranularWorkflowResult(result),
          }),
        }],
      };
    },
  );

  registerCapturedTool(
    "classify_unmatched_transactions",
    "Classify unconfirmed bank transactions that do not match any sale or purchase invoice. Read-only analysis with suggested booking defaults. History-based account distributions require a valid, enabled account allowed for the row's direction; otherwise the group stays review-only.",
    {
      accounts_dimensions_id: coerceId.describe("Bank account dimension ID"),
      date_from: z.string().optional().describe("Optional lower transaction date bound (YYYY-MM-DD)"),
      date_to: z.string().optional().describe("Optional upper transaction date bound (YYYY-MM-DD)"),
    },
    { ...readOnly, title: "Classify Unmatched Transactions" },
    async ({ accounts_dimensions_id, date_from, date_to }) => {
      // Granular tool: always the byte-identical FULL envelope (granular tools
      // are only exposed under full/EXPOSE_GRANULAR, never a guided profile).
      const outcome = await classificationOperations.analyzeUnmatched({
        accountsDimensionsId: accounts_dimensions_id,
        ...(date_from !== undefined ? { dateFrom: date_from } : {}),
        ...(date_to !== undefined ? { dateTo: date_to } : {}),
      });
      if (!outcome.ok) return toolError({ error: outcome.error.message, category: outcome.error.code });
      return {
        content: [{
          type: "text",
          text: toMcpJson(renderUnmatchedAnalysisFull({ result: outcome.value })),
        }],
      };
    },
  );

  registerCapturedTool(
    "apply_transaction_classifications",
    "Apply the output of classify_unmatched_transactions. DRY RUN by default. Expense-like categories create purchase invoices; account_distribution groups confirm bank rows only to accounts allowed for their direction. Execute rechecks chart permissions against the reviewed plan. Review-only categories are reported back.",
    {
      classifications_json: jsonObjectOrArrayInput.describe("Structured output from classify_unmatched_transactions."),
      execute: z.boolean().optional().describe("Actually create invoices and link transactions (default false = dry run)"),
      plan_handle: z.string().optional().describe("Consume-once handle from the matching dry run. REQUIRED when execute=true."),
    },
    { ...batch, title: "Apply Transaction Classifications" },
    async ({ classifications_json, execute, plan_handle }) => {
      // Granular tool: always the byte-identical FULL envelope (granular tools
      // are only exposed under full/EXPOSE_GRANULAR, never a guided profile).
      const outcome = await classificationOperations.applyClassifications({
        classificationsJson: classifications_json,
        execute,
        ...(plan_handle !== undefined ? { planHandle: plan_handle } : {}),
      });
      if (!outcome.ok) return toolError({ error: outcome.error.message, category: outcome.error.code });
      return {
        content: [{
          type: "text",
          text: toMcpJson(renderApplyClassificationsFull({
            result: outcome.value,
            classificationsJson: classifications_json,
          })),
        }],
      };
    },
  );

  registerTool(server,
    "classify_bank_transactions",
    "For unmatched drafts, pass accounts_dimensions_id from the bank row to classify and read any payroll guidance before advising. classify groups; dry_run_apply previews; execute_apply requires approval. History-based account distributions require an enabled account allowed for the bank row's direction, rechecked at execute.",
    {
      mode: z.enum(["classify", "dry_run_apply", "execute_apply"]).optional().describe("Workflow phase to run. Defaults to classify."),
      accounts_dimensions_id: coerceId.optional().describe("Bank account dimension ID. Required for mode='classify'."),
      date_from: z.string().optional().describe("Optional lower transaction date bound for mode='classify' (YYYY-MM-DD)."),
      date_to: z.string().optional().describe("Optional upper transaction date bound for mode='classify' (YYYY-MM-DD)."),
      classifications_json: jsonObjectOrArrayInput.optional().describe("Structured output from mode='classify'. Required for apply modes."),
      plan_handle: z.string().optional().describe("Consume-once handle returned by mode='dry_run_apply'. REQUIRED for mode='execute_apply'."),
    },
    { ...batch, title: "Classify Bank Transactions" },
    async ({ mode, accounts_dimensions_id, date_from, date_to, classifications_json, plan_handle }) => {
      const selectedMode = mode ?? "classify";
      let delegatedTool: string;
      let delegatedArgs: Record<string, unknown>;
      // Call the typed operation + presenter DIRECTLY — no invokeCapturedTool /
      // parseMcpResponse round-trip. delegated_tool/delegated_args still report
      // the granular tool + args this merged entry point routes to. Guided
      // profiles get the token-lean compact summary; standard/full keep the
      // byte-identical full envelope.
      let result: unknown;

      if (selectedMode === "classify") {
        if (accounts_dimensions_id === undefined) {
          throw new Error("accounts_dimensions_id is required when mode is classify");
        }
        delegatedTool = "classify_unmatched_transactions";
        delegatedArgs = {
          accounts_dimensions_id,
          ...(date_from !== undefined ? { date_from } : {}),
          ...(date_to !== undefined ? { date_to } : {}),
        };
        const outcome = await classificationOperations.analyzeUnmatched({
          accountsDimensionsId: accounts_dimensions_id,
          ...(date_from !== undefined ? { dateFrom: date_from } : {}),
          ...(date_to !== undefined ? { dateTo: date_to } : {}),
        });
        if (!outcome.ok) return toolError({ error: outcome.error.message, category: outcome.error.code });
        result = useCompactReceipts()
          ? renderClassificationAnalysisCompact({
              result: outcome.value,
              accountsDimensionsId: accounts_dimensions_id,
              ...(date_from !== undefined ? { dateFrom: date_from } : {}),
              ...(date_to !== undefined ? { dateTo: date_to } : {}),
              ...((): { connectionName?: string } => {
                const connectionName = activeConnectionName();
                return connectionName !== undefined ? { connectionName } : {};
              })(),
            })
          : renderUnmatchedAnalysisFull({ result: outcome.value });
      } else {
        if (classifications_json === undefined) {
          throw new Error("classifications_json is required when applying transaction classifications");
        }
        const applyExecute = selectedMode === "execute_apply";
        delegatedTool = "apply_transaction_classifications";
        delegatedArgs = {
          classifications_json,
          execute: applyExecute,
          ...(plan_handle !== undefined ? { plan_handle } : {}),
        };
        const outcome = await classificationOperations.applyClassifications({
          classificationsJson: classifications_json,
          execute: applyExecute,
          ...(plan_handle !== undefined ? { planHandle: plan_handle } : {}),
        });
        if (!outcome.ok) return toolError({ error: outcome.error.message, category: outcome.error.code });
        result = useCompactReceipts()
          ? renderApplyClassificationsCompact({
              result: outcome.value,
              classificationsJson: classifications_json,
              ...((): { connectionName?: string } => {
                const connectionName = activeConnectionName();
                return connectionName !== undefined ? { connectionName } : {};
              })(),
            })
          : renderApplyClassificationsFull({
              result: outcome.value,
              classificationsJson: classifications_json,
            });
      }

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            recommended_entry_point: "classify_bank_transactions",
            mode: selectedMode,
            delegated_tool: delegatedTool,
            delegated_args: delegatedArgs,
            result: remapHiddenGranularWorkflowResult(result),
          }),
        }],
      };
    },
  );
}
