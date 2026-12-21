import { BaiduOAuthManager } from "./oauth";
import { buildMultipartFormData } from "./multipart";
import {
  BaiduCreateResponse,
  BaiduFileItem,
  BaiduFileMeta,
  BaiduFileMetasResponse,
  BaiduListResponse,
  BaiduPcsUploadResponse,
  BaiduPrecreateResponse,
  BaiduFileManagerResponse,
  DelayFn,
  FatalApiError,
  HttpRequestFn,
  HttpRequestParam,
  HttpResponse,
  defaultDelay,
  parseJsonPreserveIds,
  sanitizeErrorMessage
} from "./types";
import { HTTP_REQUEST_TIMEOUT_MS, withTimeout } from "../sync/timeout";
import { t } from "../i18n";

const FILEMETAS_BATCH_SIZE = 100;
const DELETE_BATCH_SIZE = 100;
const LIST_PAGE_LIMIT = 1000;
export const MAX_BFS_CONCURRENCY = 3;
export const LISTALL_UNSUPPORTED_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_LISTALL_CACHE_ENTRIES = 20;

export function buildListallCacheKey(appKey: string, cleanPath: string): string {
  const trimmedKey = (appKey || "").trim();
  const normalizedPath = (cleanPath || "/").normalize("NFC");
  return `${trimmedKey}::${normalizedPath}`;
}

export function pruneListallUnsupportedCache(
  cache: Record<string, number> | undefined,
  now: number = Date.now(),
  maxEntries: number = MAX_LISTALL_CACHE_ENTRIES
): Record<string, number> {
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) {
    return {};
  }

  const validEntries: Array<[string, number]> = [];
  for (const [key, ts] of Object.entries(cache)) {
    if (
      typeof ts === "number" &&
      Number.isFinite(ts) &&
      ts > 0 &&
      now - ts < LISTALL_UNSUPPORTED_TTL_MS
    ) {
      validEntries.push([key, ts]);
    }
  }

  if (validEntries.length > maxEntries) {
    validEntries.sort((a, b) => b[1] - a[1]);
    validEntries.length = maxEntries;
  }

  const pruned: Record<string, number> = {};
  for (const [key, ts] of validEntries) {
    pruned[key] = ts;
  }
  return pruned;
}

interface RetryOptions {
  expectJson: boolean;
  maxRetries?: number;
  initialDelayMs?: number;
}

export interface BaiduClientOptions {
  delayFn?: DelayFn;
  onWarn?: (message: string) => void;
  onInfo?: (message: string) => void;
  requestTimeoutMs?: number;
  getConcurrency?: () => number;
  isListallUnsupported?: (cleanPath: string) => boolean;
  markListallUnsupported?: (cleanPath: string) => void | Promise<void>;
}

export interface BaiduListAllResult {
  files: BaiduFileItem[];
  dirs: BaiduFileItem[];
}

export type RemoteDirEmptyStatus = "empty" | "non-empty" | "missing";

type RecursiveListOutcome =
  | { status: "ok"; files: BaiduFileItem[]; dirs: BaiduFileItem[] }
  | { status: "fallback"; isScopeUnsupported: boolean };

class RetryableRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryableRequestError";
  }
}

function getApiErrorCode(data: { errno?: number; error_code?: number }): number | null {
  if (typeof data.errno === "number") {
    return data.errno !== 0 ? data.errno : null;
  }
  if (typeof data.error_code === "number") {
    return data.error_code !== 0 ? data.error_code : null;
  }
  return null;
}

function startsWithJsonObject(buffer: ArrayBuffer): boolean {
  const view = new Uint8Array(buffer);
  for (let i = 0; i < view.length; i++) {
    const b = view[i];
    // Skip ASCII whitespace (space, tab, LF, CR)
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) continue;
    return b === 0x7b; // '{'
  }
  return false;
}

function decodeSmallBufferToUtf8(buffer: ArrayBuffer): string {
  try {
    return new TextDecoder().decode(buffer);
  } catch {
    return "";
  }
}

export class BaiduClient {
  private delayFn: DelayFn;
  private onWarn?: (message: string) => void;
  private onInfo?: (message: string) => void;
  private requestTimeoutMs: number;
  private getConcurrency?: () => number;
  private isListallUnsupported?: (cleanPath: string) => boolean;
  private markListallUnsupported?: (cleanPath: string) => void | Promise<void>;
  private listallUnsupportedPaths = new Map<string, number>();

  constructor(
    private oauth: BaiduOAuthManager,
    private httpRequest: HttpRequestFn,
    options: BaiduClientOptions = {}
  ) {
    this.delayFn = options.delayFn ?? defaultDelay;
    this.onWarn = options.onWarn;
    this.onInfo = options.onInfo;
    this.requestTimeoutMs = options.requestTimeoutMs ?? HTTP_REQUEST_TIMEOUT_MS;
    this.getConcurrency = options.getConcurrency;
    this.isListallUnsupported = options.isListallUnsupported;
    this.markListallUnsupported = options.markListallUnsupported;
  }

  clearListallUnsupportedCache(): void {
    this.listallUnsupportedPaths.clear();
  }

  private async requestWithRetry(
    buildParam: (token: string) => HttpRequestParam,
    options: RetryOptions
  ): Promise<HttpResponse> {
    const maxRetries = options.maxRetries ?? 3;
    let delay = options.initialDelayMs ?? 1000;
    let lastError: unknown = null;
    let token = await this.oauth.refreshTokenIfNeeded(false);

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const param = buildParam(token);
        const resp = await withTimeout(
          this.httpRequest({
            ...param,
            throw: false
          }),
          this.requestTimeoutMs,
          `http.${param.method || "GET"}`,
          "http"
        );

        // HTTP 401 -> force token refresh (deduped against failedToken) and retry with new token
        if (resp.status === 401) {
          token = await this.oauth.refreshTokenIfNeeded(true, token);
          throw new RetryableRequestError("HTTP 401 Unauthorized (token refreshed)");
        }

        // Transient server / rate limit HTTP status
        if (resp.status === 429 || resp.status >= 500) {
          throw new RetryableRequestError(`Server Error HTTP ${resp.status}`);
        }

        if (resp.status === 200) {
          if (options.expectJson) {
            const parsed = parseJsonPreserveIds<{ errno?: number; error_code?: number }>(resp.text);
            const errno = parsed.errno;
            const errorCode = parsed.error_code;

            // Baidu xpan rate limit (31034) or PCS QPS/throttle (31034 / 31326)
            if (errno === 31034 || errorCode === 31034 || errorCode === 31326) {
              throw new RetryableRequestError(`Baidu Rate Limit Hit (${errno ?? errorCode})`);
            }

            // Baidu xpan invalid token (-6) or PCS invalid/expired token (110 / 111)
            if (errno === -6 || errorCode === 110 || errorCode === 111) {
              token = await this.oauth.refreshTokenIfNeeded(true, token);
              throw new RetryableRequestError(`Token expired (${errno ?? errorCode})`);
            }
          } else {
            // Binary download path: NEVER blindly invoke JSON.parse on arbitrary binary bodies.
            // Inspect any tiny `{...}` payload (even under application/octet-stream) for Baidu API
            // error envelopes so HTTP 200 error JSON (e.g. expired dlink 31360) never overwrites files.
            if (
              resp.arrayBuffer.byteLength > 0 &&
              resp.arrayBuffer.byteLength < 4096 &&
              startsWithJsonObject(resp.arrayBuffer)
            ) {
              const snippet = decodeSmallBufferToUtf8(resp.arrayBuffer);
              try {
                const maybeErr = JSON.parse(snippet) as {
                  errno?: number;
                  error_code?: number;
                  error_msg?: string;
                  errmsg?: string;
                  show_msg?: string;
                  request_id?: unknown;
                };
                const hasBaiduErrorSignature =
                  maybeErr !== null &&
                  typeof maybeErr === "object" &&
                  !Array.isArray(maybeErr) &&
                  ("request_id" in maybeErr ||
                    ("error_code" in maybeErr && "error_msg" in maybeErr) ||
                    ("errno" in maybeErr && ("errmsg" in maybeErr || "show_msg" in maybeErr)));

                if (hasBaiduErrorSignature) {
                  const code =
                    typeof maybeErr.error_code === "number"
                      ? maybeErr.error_code
                      : typeof maybeErr.errno === "number"
                        ? maybeErr.errno
                        : 0;
                  if (code === 31034 || code === 31326) {
                    throw new RetryableRequestError(`Baidu Download Rate Limit (${code})`);
                  }
                  if (code === -6 || code === 110 || code === 111) {
                    token = await this.oauth.refreshTokenIfNeeded(true, token);
                    throw new RetryableRequestError(`Download Token Expired (${code})`);
                  }
                  if (code !== 0) {
                    throw new FatalApiError(
                      t("client.downloadApiError", {
                        code,
                        detail: sanitizeErrorMessage(
                          maybeErr.error_msg || maybeErr.errmsg || maybeErr.show_msg || snippet
                        )
                      }),
                      code
                    );
                  }
                }
              } catch (e: unknown) {
                if (e instanceof RetryableRequestError || e instanceof FatalApiError) {
                  throw e;
                }
                // Legitimate JSON/text file downloaded by user; return as-is
              }
            }
          }
        }

        return resp;
      } catch (err: unknown) {
        lastError = err;
        const isRetryable =
          err instanceof RetryableRequestError ||
          (!(err instanceof FatalApiError) && !(err instanceof Error && err.name === "SyntaxError"));

        if (attempt < maxRetries && isRetryable) {
          const jitter = Math.random() * 300;
          await this.delayFn(delay + jitter);
          delay *= 2;
        } else {
          break;
        }
      }
    }

    const rawMsg = lastError instanceof Error ? lastError.message : String(lastError);
    if (lastError instanceof FatalApiError) {
      throw new FatalApiError(sanitizeErrorMessage(rawMsg), lastError.code);
    }
    throw new Error(sanitizeErrorMessage(rawMsg));
  }

  /**
   * Lists all files under rootPath (files only; preserves backward compatibility).
   */
  async listAll(rootPath: string): Promise<BaiduFileItem[]> {
    const { files } = await this.listAllEntries(rootPath);
    return files;
  }

  /**
   * Lists all files AND subdirectories under rootPath in a single traversal.
   * Uses Baidu's recursive `xpan/multimedia?method=listall` endpoint first (1-2 requests total),
   * and automatically falls back to bounded-parallel `xpan/file?method=list` BFS if unavailable.
   */
  async listAllEntries(rootPath: string): Promise<BaiduListAllResult> {
    const cleanPath =
      rootPath.length > 1 && rootPath.endsWith("/")
        ? rootPath.slice(0, -1)
        : rootPath || "/";
    const cachePathKey = cleanPath.normalize("NFC");

    const cachedAt = this.listallUnsupportedPaths.get(cachePathKey);
    const isMemoryUnsupported =
      cachedAt !== undefined && Date.now() - cachedAt < LISTALL_UNSUPPORTED_TTL_MS;
    if (cachedAt !== undefined && !isMemoryUnsupported) {
      this.listallUnsupportedPaths.delete(cachePathKey);
    }

    const isPersistedUnsupported = this.isListallUnsupported?.(cleanPath) ?? false;
    if (isMemoryUnsupported || isPersistedUnsupported) {
      return this.listAllByBfs(cleanPath);
    }

    const recursiveOutcome = await this.tryListAllRecursive(cleanPath);
    if (recursiveOutcome.status === "ok") {
      return { files: recursiveOutcome.files, dirs: recursiveOutcome.dirs };
    }

    const bfsResult = await this.listAllByBfs(cleanPath);

    // Only persist & announce scope-restricted listall fallback (errno 20020) once standard
    // directory listing succeeds on the same path, preventing invalid paths from polluting cache.
    if (recursiveOutcome.isScopeUnsupported) {
      const alreadyMarked = this.listallUnsupportedPaths.has(cachePathKey);
      this.listallUnsupportedPaths.set(cachePathKey, Date.now());
      if (!alreadyMarked) {
        this.onInfo?.(t("engine.listallFallbackScope"));
      }
      try {
        await this.markListallUnsupported?.(cleanPath);
      } catch {
        // Best-effort cache persistence; never fail a completed directory scan
      }
    }

    return bfsResult;
  }

  private async tryListAllRecursive(cleanPath: string): Promise<RecursiveListOutcome> {
    const allFiles: BaiduFileItem[] = [];
    const allDirs: BaiduFileItem[] = [];
    const seenFsIds = new Set<string>();
    const seenDirKeys = new Set<string>([cleanPath.normalize("NFC")]);
    let cursor = 0;
    let hasMore = true;

    while (hasMore) {
      const currentCursor = cursor;
      const resp = await this.requestWithRetry(
        (token) => ({
          url: `https://pan.baidu.com/rest/2.0/xpan/multimedia?method=listall&path=${encodeURIComponent(
            cleanPath
          )}&recursion=1&start=${currentCursor}&limit=${LIST_PAGE_LIMIT}&access_token=${encodeURIComponent(token)}`,
          method: "GET"
        }),
        { expectJson: true }
      );

      if (resp.status !== 200) {
        this.onWarn?.(t("engine.listallFallback", { errno: `HTTP ${resp.status}` }));
        return { status: "fallback", isScopeUnsupported: false };
      }

      const data = parseJsonPreserveIds<BaiduListResponse>(resp.text);
      // NEVER treat errno 20020 ("path outside allowed scope"), gateway error_code, or any
      // non-zero/malformed listall response as an empty remote directory. Fall back to BFS.
      const apiErr = getApiErrorCode(data);
      if (apiErr !== null || (data.errno === undefined && !Array.isArray(data.list))) {
        if (apiErr === 20020) {
          return { status: "fallback", isScopeUnsupported: true };
        }
        const errCode = apiErr ?? "missing_errno";
        this.onWarn?.(t("engine.listallFallback", { errno: errCode }));
        return { status: "fallback", isScopeUnsupported: false };
      }

      if (data.list && Array.isArray(data.list)) {
        for (const item of data.list) {
          if (item.isdir === 1) {
            const dirKey = item.path.replace(/\/+$/, "").normalize("NFC");
            if (dirKey && !seenDirKeys.has(dirKey)) {
              seenDirKeys.add(dirKey);
              allDirs.push(item);
            }
            continue;
          }
          const idKey = String(item.fs_id);
          if (!seenFsIds.has(idKey)) {
            seenFsIds.add(idKey);
            allFiles.push(item);
          }
        }
      }

      if (data.has_more === 1) {
        const nextCursor = data.cursor !== undefined ? Number(data.cursor) : Number.NaN;
        // Never silently truncate paginated results; fall back to BFS if cursor stops advancing.
        if (!Number.isFinite(nextCursor) || nextCursor <= currentCursor) {
          this.onWarn?.(t("engine.listallFallback", { errno: "invalid_cursor" }));
          return { status: "fallback", isScopeUnsupported: false };
        }
        cursor = nextCursor;
      } else {
        hasMore = false;
      }
    }

    return { status: "ok", files: allFiles, dirs: allDirs };
  }

  private async listAllByBfs(cleanPath: string): Promise<BaiduListAllResult> {
    const allFiles: BaiduFileItem[] = [];
    const allDirs: BaiduFileItem[] = [];
    const seenFsIds = new Set<string>();
    const visitedDirs = new Set<string>([cleanPath.normalize("NFC")]);
    const dirQueue: string[] = [cleanPath];

    const rawConcurrency = this.getConcurrency?.();
    const normalizedConcurrency =
      typeof rawConcurrency === "number" && Number.isFinite(rawConcurrency)
        ? Math.floor(rawConcurrency)
        : MAX_BFS_CONCURRENCY;
    const maxWorkers = Math.max(1, Math.min(MAX_BFS_CONCURRENCY, normalizedConcurrency));

    return new Promise<BaiduListAllResult>((resolve, reject) => {
      let activeWorkers = 0;
      let firstError: unknown = null;
      let rootMissing = false;
      let settled = false;

      const finishResolve = (result: BaiduListAllResult): void => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const finishReject = (err: unknown): void => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const processDir = async (currentDir: string): Promise<void> => {
        let start = 0;
        let hasMore = true;

        while (hasMore && !settled && firstError === null && !rootMissing) {
          const currentStart = start;
          const resp = await this.requestWithRetry(
            (token) => ({
              url: `https://pan.baidu.com/rest/2.0/xpan/file?method=list&dir=${encodeURIComponent(
                currentDir
              )}&order=name&desc=0&start=${currentStart}&limit=${LIST_PAGE_LIMIT}&web=web&folder=0&access_token=${encodeURIComponent(token)}`,
              method: "GET"
            }),
            { expectJson: true }
          );

          if (settled || firstError !== null || rootMissing) {
            return;
          }

          if (resp.status !== 200) {
            throw new Error(t("client.listHttpError", { status: resp.status }));
          }

          const data = parseJsonPreserveIds<BaiduListResponse>(resp.text);
          // Only treat -9 / 31066 ("directory not found") as an uninitialized empty vault on the
          // very first page of the root path. Never swallow 20020, gateway error_code, or
          // mid-traversal/mid-pagination errors, which would otherwise produce a truncated listing.
          if (
            (data.errno === -9 || data.errno === 31066) &&
            currentDir === cleanPath &&
            currentStart === 0
          ) {
            rootMissing = true;
            return;
          }

          const apiErr = getApiErrorCode(data);
          if (apiErr !== null || (data.errno === undefined && !Array.isArray(data.list))) {
            throw new Error(t("client.listApiError", { errno: apiErr ?? "missing_errno" }));
          }

          if (data.list && Array.isArray(data.list)) {
            let addedSubdir = false;
            for (const item of data.list) {
              if (item.isdir === 1) {
                const dirKey = item.path.replace(/\/+$/, "").normalize("NFC");
                if (dirKey && !visitedDirs.has(dirKey)) {
                  visitedDirs.add(dirKey);
                  allDirs.push(item);
                  dirQueue.push(item.path);
                  addedSubdir = true;
                }
              } else {
                const idKey = String(item.fs_id);
                if (!seenFsIds.has(idKey)) {
                  seenFsIds.add(idKey);
                  allFiles.push(item);
                }
              }
            }
            if (addedSubdir) {
              schedule();
            }
            if (data.list.length < LIST_PAGE_LIMIT) {
              hasMore = false;
            } else {
              start += LIST_PAGE_LIMIT;
            }
          } else {
            hasMore = false;
          }
        }
      };

      const schedule = (): void => {
        if (settled) return;
        if (firstError !== null) {
          finishReject(firstError);
          return;
        }
        if (rootMissing) {
          finishResolve({ files: [], dirs: [] });
          return;
        }

        while (activeWorkers < maxWorkers && dirQueue.length > 0 && !settled) {
          const currentDir = dirQueue.shift()!;
          activeWorkers++;
          void processDir(currentDir)
            .catch((err: unknown) => {
              if (firstError === null) {
                firstError = err;
              }
              finishReject(firstError);
            })
            .finally(() => {
              activeWorkers--;
              schedule();
            });
        }

        if (!settled && activeWorkers === 0 && dirQueue.length === 0) {
          finishResolve({ files: allFiles, dirs: allDirs });
        }
      };

      schedule();
    });
  }

  /**
   * Real-time fail-closed emptiness probe for a remote directory right before deletion.
   * Uses `xpan/file?method=list&limit=1&folder=0` so any file or subdirectory (including
   * ignored files or concurrent uploads from another device) immediately prevents recursive delete.
   */
  async checkDirectoryEmpty(remotePath: string): Promise<RemoteDirEmptyStatus> {
    const cleanDir =
      remotePath.length > 1 && remotePath.endsWith("/")
        ? remotePath.slice(0, -1)
        : remotePath || "/";

    const resp = await this.requestWithRetry(
      (token) => ({
        url: `https://pan.baidu.com/rest/2.0/xpan/file?method=list&dir=${encodeURIComponent(
          cleanDir
        )}&order=name&desc=0&start=0&limit=1&web=web&folder=0&access_token=${encodeURIComponent(token)}`,
        method: "GET"
      }),
      { expectJson: true }
    );

    if (resp.status !== 200) {
      throw new Error(t("client.listHttpError", { status: resp.status }));
    }

    const data = parseJsonPreserveIds<BaiduListResponse>(resp.text);
    if (data.errno === -9 || data.errno === 31066) {
      return "missing";
    }

    const apiErr = getApiErrorCode(data);
    if (apiErr !== null || (data.errno === undefined && !Array.isArray(data.list))) {
      throw new Error(t("client.listApiError", { errno: apiErr ?? "missing_errno" }));
    }

    if (!data.list || data.list.length === 0) {
      return "empty";
    }
    return "non-empty";
  }

  /**
   * Batch fetches file metadata (including dlink) in chunks of up to 100 fs_ids.
   */
  async getFileMetas(fsIds: Array<string | number>): Promise<Map<string, BaiduFileMeta>> {
    const result = new Map<string, BaiduFileMeta>();
    if (fsIds.length === 0) return result;

    const uniqueIds = Array.from(new Set(fsIds.map((id) => String(id))));

    for (let i = 0; i < uniqueIds.length; i += FILEMETAS_BATCH_SIZE) {
      const chunk = uniqueIds.slice(i, i + FILEMETAS_BATCH_SIZE);
      const fsidsParam = `[${chunk.join(",")}]`;

      const resp = await this.requestWithRetry(
        (token) => ({
          url: `https://pan.baidu.com/rest/2.0/xpan/multimedia?method=filemetas&fsids=${encodeURIComponent(
            fsidsParam
          )}&dlink=1&access_token=${encodeURIComponent(token)}`,
          method: "GET"
        }),
        { expectJson: true }
      );

      if (resp.status !== 200) {
        throw new Error(t("client.metaHttpError", { status: resp.status }));
      }

      const data = parseJsonPreserveIds<BaiduFileMetasResponse>(resp.text);
      const apiErr = getApiErrorCode(data);
      if (apiErr !== null || (data.errno === undefined && !Array.isArray(data.list))) {
        throw new Error(t("client.metaApiError", { errno: apiErr ?? "missing_errno" }));
      }
      if (data.list && Array.isArray(data.list)) {
        for (const meta of data.list) {
          result.set(String(meta.fs_id), meta);
        }
      }
    }

    return result;
  }

  async getFileMeta(fsId: string | number): Promise<BaiduFileMeta> {
    const metas = await this.getFileMetas([fsId]);
    const meta = metas.get(String(fsId));
    if (!meta) {
      throw new Error(t("client.metaNotFound", { fsId: String(fsId) }));
    }
    return meta;
  }

  async downloadFile(dlink: string): Promise<ArrayBuffer> {
    const connector = dlink.includes("?") ? "&" : "?";

    const resp = await this.requestWithRetry(
      (token) => ({
        url: `${dlink}${connector}access_token=${encodeURIComponent(token)}`,
        method: "GET",
        headers: {
          "User-Agent": "pan.baidu.com"
        }
      }),
      { expectJson: false }
    );

    if (resp.status !== 200) {
      throw new FatalApiError(t("client.downloadHttpError", { status: resp.status }), resp.status);
    }

    return resp.arrayBuffer;
  }

  async precreate(
    remotePath: string,
    size: number,
    blockList: string[],
    rapidHashes?: { contentMd5?: string; sliceMd5?: string },
    localMtimeSec?: number
  ): Promise<BaiduPrecreateResponse> {
    const fields: Record<string, string> = {
      path: remotePath,
      size: size.toString(),
      isdir: "0",
      autoinit: "1",
      rtype: "3", // overwrite existing
      block_list: JSON.stringify(blockList)
    };

    if (rapidHashes?.contentMd5) {
      fields["content-md5"] = rapidHashes.contentMd5;
    }
    if (rapidHashes?.sliceMd5) {
      fields["slice-md5"] = rapidHashes.sliceMd5;
    }
    if (
      typeof localMtimeSec === "number" &&
      Number.isFinite(localMtimeSec) &&
      localMtimeSec > 0
    ) {
      fields["local_mtime"] = String(Math.floor(localMtimeSec));
    }

    const bodyStr = new URLSearchParams(fields).toString();

    const resp = await this.requestWithRetry(
      (token) => ({
        url: `https://pan.baidu.com/rest/2.0/xpan/file?method=precreate&access_token=${encodeURIComponent(token)}`,
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: bodyStr
      }),
      { expectJson: true }
    );

    if (resp.status !== 200) {
      throw new Error(
        t("client.precreateHttpError", {
          status: resp.status,
          detail: sanitizeErrorMessage(resp.text || "")
        })
      );
    }

    const data = parseJsonPreserveIds<BaiduPrecreateResponse>(resp.text);
    const apiErr = getApiErrorCode(data);
    if (apiErr !== null || data.errno !== 0) {
      throw new Error(
        t("client.precreateApiError", {
          errno: apiErr ?? String(data.errno ?? "missing_errno"),
          detail: sanitizeErrorMessage(resp.text || "")
        })
      );
    }

    return data;
  }

  async uploadSlice(
    remotePath: string,
    uploadid: string,
    partseq: number,
    sliceBuffer: ArrayBuffer
  ): Promise<string> {
    const { body, contentType } = buildMultipartFormData(sliceBuffer, "file", "blob");

    const resp = await this.requestWithRetry(
      (token) => ({
        url: `https://d.pcs.baidu.com/rest/2.0/pcs/superfile2?method=upload&type=tmpfile&uploadid=${encodeURIComponent(
          uploadid
        )}&partseq=${partseq}&path=${encodeURIComponent(remotePath)}&access_token=${encodeURIComponent(token)}`,
        method: "POST",
        headers: {
          "Content-Type": contentType
        },
        body: body
      }),
      { expectJson: true }
    );

    if (resp.status !== 200) {
      throw new Error(
        t("client.uploadSliceHttpError", {
          partseq,
          status: resp.status,
          detail: sanitizeErrorMessage(resp.text || "")
        })
      );
    }

    const data = parseJsonPreserveIds<BaiduPcsUploadResponse>(resp.text);
    if (data.error_code && data.error_code !== 0) {
      throw new Error(
        t("client.uploadSliceApiError", {
          partseq,
          code: data.error_code,
          detail: sanitizeErrorMessage(data.error_msg || resp.text || "")
        })
      );
    }

    return data.md5 || "";
  }

  async createFile(
    remotePath: string,
    size: number,
    uploadid: string,
    blockList: string[],
    localMtimeSec?: number
  ): Promise<BaiduCreateResponse> {
    const fields: Record<string, string> = {
      path: remotePath,
      size: size.toString(),
      isdir: "0",
      rtype: "3",
      uploadid: uploadid,
      block_list: JSON.stringify(blockList)
    };
    if (
      typeof localMtimeSec === "number" &&
      Number.isFinite(localMtimeSec) &&
      localMtimeSec > 0
    ) {
      fields["local_mtime"] = String(Math.floor(localMtimeSec));
    }
    const bodyStr = new URLSearchParams(fields).toString();

    const resp = await this.requestWithRetry(
      (token) => ({
        url: `https://pan.baidu.com/rest/2.0/xpan/file?method=create&access_token=${encodeURIComponent(token)}`,
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: bodyStr
      }),
      { expectJson: true }
    );

    if (resp.status !== 200) {
      throw new Error(
        t("client.createHttpError", {
          status: resp.status,
          detail: sanitizeErrorMessage(resp.text || "")
        })
      );
    }

    const data = parseJsonPreserveIds<BaiduCreateResponse>(resp.text);
    const apiErr = getApiErrorCode(data);
    if (apiErr !== null || data.errno !== 0) {
      throw new Error(
        t("client.createApiError", {
          errno: apiErr ?? String(data.errno ?? "missing_errno"),
          detail: sanitizeErrorMessage(resp.text || "")
        })
      );
    }

    return data;
  }

  async createDirectory(remotePath: string): Promise<void> {
    const bodyStr = new URLSearchParams({
      path: remotePath,
      size: "0",
      isdir: "1",
      rtype: "0"
    }).toString();

    const resp = await this.requestWithRetry(
      (token) => ({
        url: `https://pan.baidu.com/rest/2.0/xpan/file?method=create&access_token=${encodeURIComponent(token)}`,
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: bodyStr
      }),
      { expectJson: true }
    );

    const data = parseJsonPreserveIds<BaiduCreateResponse>(resp.text);
    // errno 0 = success, -8 = dir already exists (ignore)
    if (data.errno !== 0 && data.errno !== -8) {
      console.warn(`[BaiduSync] createDirectory warning path=${remotePath} errno=${data.errno}`);
    }
  }

  async deleteFiles(remotePaths: string[]): Promise<void> {
    if (remotePaths.length === 0) return;

    for (let i = 0; i < remotePaths.length; i += DELETE_BATCH_SIZE) {
      const batch = remotePaths.slice(i, i + DELETE_BATCH_SIZE);
      const bodyStr = new URLSearchParams({
        filelist: JSON.stringify(batch)
      }).toString();

      const resp = await this.requestWithRetry(
        (token) => ({
          url: `https://pan.baidu.com/rest/2.0/xpan/file?method=filemanager&opera=delete&access_token=${encodeURIComponent(token)}`,
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded"
          },
          body: bodyStr
        }),
        { expectJson: true }
      );

      if (resp.status !== 200) {
        throw new Error(
          t("client.deleteHttpError", {
            status: resp.status,
            detail: sanitizeErrorMessage(resp.text || "")
          })
        );
      }

      const data = parseJsonPreserveIds<BaiduFileManagerResponse>(resp.text);
      const apiErr = getApiErrorCode(data);
      if (data.errno === 12 && Array.isArray(data.info)) {
        // errno 12 indicates partial batch failure; ignore already-missing paths (-9 / 31066)
        const fatalItems = data.info.filter(
          (item) => item.errno !== 0 && item.errno !== -9 && item.errno !== 31066
        );
        if (fatalItems.length > 0) {
          throw new Error(
            t("client.deleteApiError", {
              errno: data.errno,
              detail: sanitizeErrorMessage(JSON.stringify(fatalItems))
            })
          );
        }
      } else if (apiErr !== null || data.errno !== 0) {
        throw new Error(
          t("client.deleteApiError", {
            errno: apiErr ?? String(data.errno ?? "missing_errno"),
            detail: sanitizeErrorMessage(resp.text || "")
          })
        );
      } else if (Array.isArray(data.info)) {
        const fatalItems = data.info.filter(
          (item) => item.errno !== 0 && item.errno !== -9 && item.errno !== 31066
        );
        if (fatalItems.length > 0) {
          throw new Error(
            t("client.deleteApiError", {
              errno: fatalItems[0].errno,
              detail: sanitizeErrorMessage(JSON.stringify(fatalItems))
            })
          );
        }
      }
    }
  }
}
