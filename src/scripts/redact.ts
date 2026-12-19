import _ from "lodash";
import assert from "assert";
import DB, { Database } from "better-sqlite3";
import { readFileSync } from "fs";
import {
  FunctionCall,
  QPFResult,
  Trace,
  XHRRequest,
} from "../core/QPFResult";
import {
  getAbstractCallsFromFunctionCall,
  getAbstractCallsFromXHRRequest,
} from "../core/psm/QPFAbstractResult";
import DataArchive from "../data/DataArchive";
import { DatasetEntry } from "../data/passwords";
import canParseJSON from "../util/canParseJSON";
import toSimplifiedURL from "../util/toSimplifiedURL";

const goldenEntries = JSON.parse(
  readFileSync("pwddataset.json", "utf8"),
) as DatasetEntry[];

const publicEntries = JSON.parse(
  readFileSync("pwddataset-public.json", "utf8"),
) as DatasetEntry[];
assert(goldenEntries.length > 0);
assert(publicEntries.length === goldenEntries.length);

const goldenPasswords = new Set(
  goldenEntries.map(([password]) => password),
);

const PSM_ANALYSIS_STEP = 3;

const srcDb = new DB(process.argv[2], {
  readonly: true,
  fileMustExist: true,
});

const dstArchive = DataArchive.open(process.argv[3]);
const dstDb = dstArchive.db;

try {
  dstDb.transaction(() => {
    copyTable(srcDb, dstDb, "meta", ["name", "data"]);
    copyTable(srcDb, dstDb, "sites", ["id", "name", "rank"]);
    copyTable(srcDb, dstDb, "register_pages", [
      "id",
      "simple_url",
      "url",
    ]);
    copyTable(srcDb, dstDb, "register_page_detection_results", [
      "site_id",
      "data",
      "register_page_id",
    ]);
    copyTable(srcDb, dstDb, "psm_analysis_results", [
      "register_page_id",
      "data",
    ]);
    copyQPFResults(srcDb, dstDb);
    copyTable(srcDb, dstDb, "performance_results", [
      "register_page_id",
      "data",
    ]);
    assertNoGoldenPasswordsInQPFResults(dstDb);
  })();
} finally {
  srcDb.close();
  dstDb.close();
}

function copyTable(
  srcDb: Database,
  dstDb: Database,
  tableName: string,
  columnNames: string[],
): void {
  const columns = columnNames.join(", ");
  const placeholders = columnNames.map(() => "?").join(", ");
  const selectStmt = srcDb.prepare(`SELECT ${columns} FROM ${tableName}`);
  const insertStmt = dstDb.prepare(
    `INSERT OR IGNORE INTO ${tableName} (${columns}) VALUES (${placeholders})`,
  );

  for (const row of selectStmt.iterate() as IterableIterator<
    Record<string, unknown>
  >) {
    insertStmt.run(columnNames.map((columnName) => row[columnName]));
  }
}

type QPFResultRow = {
  id: number;
  register_page_id: number;
  step: number;
  password: string;
  data: string;
};

function copyQPFResults(srcDb: Database, dstDb: Database): void {
  const selectStmt = srcDb.prepare("SELECT * FROM qpf_results");
  const insertStmt = dstDb.prepare(
    "INSERT OR IGNORE INTO qpf_results (id, register_page_id, step, password, data) VALUES (?, ?, ?, ?, ?)",
  );

  for (const row of selectStmt.iterate() as IterableIterator<QPFResultRow>) {
    const { id, register_page_id, step } = row;
    let { password, data } = row;
    if (step === PSM_ANALYSIS_STEP) {
      const qpfResult = JSON.parse(data) as QPFResult;
      assert(qpfResult.password === password);
      const redactedQPFResult = redactQPFResult(qpfResult);
      password = redactedQPFResult.password;
      data = JSON.stringify(redactedQPFResult);
    }
    insertStmt.run([id, register_page_id, step, password, data]);
  }
}

function assertNoGoldenPasswordsInQPFResults(db: Database): void {
  const rows = db
    .prepare("SELECT id, password, data FROM qpf_results WHERE step = ?")
    .iterate(PSM_ANALYSIS_STEP) as IterableIterator<
    Pick<QPFResultRow, "id" | "password" | "data">
  >;

  for (const { id, password, data } of rows) {
    const qpfResult = JSON.parse(data) as QPFResult;
    assert(qpfResult.password === password);
    assert(
      !containsGoldenPassword(password),
      `Unredacted password found in qpf_results.password (id: ${id})`,
    );

    for (const trace of [qpfResult.fillTrace, qpfResult.blurTrace]) {
      if (!trace) continue;
      for (const { ret } of trace.functionCalls) {
        assert(
          !containsGoldenPassword(ret),
          `Unredacted password found in a function call (qpf_result_id: ${id})`,
        );
      }
      for (const { body, responseText } of trace.xhrRequests) {
        assert(
          !containsGoldenPassword(body),
          `Unredacted password found in an XHR body (qpf_result_id: ${id})`,
        );
        assert(
          !containsGoldenPassword(responseText),
          `Unredacted password found in an XHR response (qpf_result_id: ${id})`,
        );
      }
    }
  }
}

function containsGoldenPassword(value: unknown): boolean {
  if (typeof value === "string") {
    if (goldenPasswords.has(value)) return true;

    if (canParseJSON(value) && containsGoldenPassword(JSON.parse(value))) {
      return true;
    }

    try {
      const decodedValue = decodeURIComponent(value);
      if (
        decodedValue !== value &&
        containsGoldenPassword(decodedValue)
      ) {
        return true;
      }
    } catch {}

    try {
      const url = new URL(value);
      if (
        containsGoldenPassword(url.username) ||
        containsGoldenPassword(url.password) ||
        url.pathname
          .split("/")
          .some((pathPart) => containsGoldenPassword(pathPart)) ||
        [...url.searchParams].some(
          ([, value]) => containsGoldenPassword(value),
        )
      ) {
        return true;
      }
    } catch {}

    if (value.includes("=") && !value.includes("://")) {
      const searchParams = new URLSearchParams(value);
      if (
        [...searchParams].some(
          ([, value]) => containsGoldenPassword(value),
        )
      ) {
        return true;
      }
    }

    return false;
  }

  if (Array.isArray(value)) {
    return value.some((entry) => containsGoldenPassword(entry));
  }

  if (typeof value === "object" && value !== null) {
    return Object.values(value).some((value) => containsGoldenPassword(value));
  }

  return false;
}

function redactQPFResult(src: QPFResult): QPFResult {
  const { password: goldenPassword, fillTrace, blurTrace } = src;
  const passwordIndex = goldenEntries.findIndex(
    ([password]) => password === goldenPassword,
  );
  assert(passwordIndex !== -1, `Password not found: ${goldenPassword}`);
  const publicPassword = publicEntries[passwordIndex][0];
  return {
    password: publicPassword,
    fillTrace: fillTrace && redactTrace(fillTrace, publicPassword),
    blurTrace: blurTrace && redactTrace(blurTrace, publicPassword),
  };
}

function redactTrace(src: Trace, publicPassword: string): Trace {
  const { functionCalls, xhrRequests, mutationKeys } = src;
  const result = {
    functionCalls: functionCalls.map((functionCall) =>
      redactFunctionCall(functionCall, publicPassword),
    ),
    xhrRequests: xhrRequests.map((xhrRequest) =>
      redactXHRRequest(xhrRequest, publicPassword),
    ),
    mutationKeys,
  };
  assert(
    _.isEqual(
      functionCalls.map((functionCall) =>
        getAbstractCallsFromFunctionCall(functionCall),
      ),
      result.functionCalls.map((functionCall) =>
        getAbstractCallsFromFunctionCall(functionCall),
      ),
    ),
  );
  assert(
    _.isEqual(
      xhrRequests.map((xhrRequest) =>
        getAbstractCallsFromXHRRequest(xhrRequest),
      ),
      result.xhrRequests.map((xhrRequest) =>
        getAbstractCallsFromXHRRequest(xhrRequest),
      ),
    ),
  );
  return result;
}

function redactFunctionCall(
  src: FunctionCall,
  _publicPassword: string,
): FunctionCall {
  const { sourceLoc } = src;
  const srcSafe = { sourceLoc };
  const abstractCalls = getAbstractCallsFromFunctionCall(src);
  if (abstractCalls.length > 0) {
    if (Boolean(abstractCalls[0].type.propertyName)) {
      assert(
        abstractCalls.every((abstractCall) =>
          Boolean(abstractCall.type.propertyName),
        ),
      );
      const redactedValue = Object.fromEntries(
        abstractCalls.map(
          ({ type: { propertyName: objKey }, value: objValue }) => {
            return [objKey!, objValue];
          },
        ),
      );
      return {
        ...srcSafe,
        ret: { type: "object", id: 1, constructor: null, value: redactedValue },
      };
    } else {
      assert(abstractCalls.length === 1);
      return {
        ...srcSafe,
        ret: abstractCalls[0].value,
      };
    }
  } else {
    return {
      ...srcSafe,
      ret: undefined,
    };
  }
}

function redactXHRRequest(src: XHRRequest, publicPassword: string): XHRRequest {
  const { method, url, status } = src;
  const srcSafe = { method, url: toSimplifiedURL(url).toString(), status };
  const abstractCalls = getAbstractCallsFromXHRRequest(src);
  if (abstractCalls.length > 0) {
    if (Boolean(abstractCalls[0].type.propertyName)) {
      assert(
        abstractCalls.every((abstractCall) =>
          Boolean(abstractCall.type.propertyName),
        ),
      );
      const redactedResponse = Object.fromEntries(
        abstractCalls.map(
          ({ type: { propertyName: objKey }, value: objValue }) => {
            return [objKey!, objValue];
          },
        ),
      );
      return {
        ...srcSafe,
        body: publicPassword,
        responseText: JSON.stringify(redactedResponse),
      };
    } else {
      assert(abstractCalls.length === 1);
      return {
        ...srcSafe,
        body: publicPassword,
        responseText: JSON.stringify(abstractCalls[0].value),
      };
    }
  } else {
    return {
      ...srcSafe,
      body: "",
      responseText: JSON.stringify(null),
    };
  }
}
