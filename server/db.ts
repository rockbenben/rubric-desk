import { canonical } from './engine/payloadBuilder.js';
import { releaseIssue } from '../shared/release.js';
import type { FrozenCase } from './engine/holdout.js';
import type { ValidationScore, RankingMistake, VersionRanking, BestScore, HoldoutInfo, HoldoutRun, TestPlan, TestSummary } from '../shared/backtest.js';
import { reviewedAnswer, type ReviewContribution, type DeclineSettings } from '../shared/learning.js';
import type { QuickRecord } from '../shared/quick.js';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import crypto from 'node:crypto';
import initSqlJs, { type Database as SqlJsDatabase } from 'sql.js';
import type {
  AppSettings,
  CloudFieldConfig,
  DecisionResult,
  DecisionRule,
  DetectedStructure,
  HumanReview,
  MaterialItem,
  ProcessingScheme,
  SchemeVersion,
  ReleaseReview,
  VersionDetail,
  VersionScore,
  RuleExample,
  RawSourceRecord,
  WorkspaceSummary,
} from '../shared/types.js';

export const DEFAULT_CLOUD_CONFIG: CloudFieldConfig = {
  includeTitle: true,
  includePrimaryText: true,
  includeAttachments: false,
  selectedFields: [],
  maxTextChars: 3000,
};

export const DEFAULT_SETTINGS: AppSettings = {
  geminiApiKey: '',
  model: 'gemini-decision-2',
  adapterMode: 'mock',
  localDecisionUrl: '',
  localDecisionModel: '',
  localDecisionApiKey: '',
  rpm: 120,
  tpm: 50000,
  rpd: 10000,
  concurrency: 2,
  lowConfidenceThreshold: 0.75,
  refinerMode: 'd2_only',
  refinerProviderKey: '',
  refinerUrl: '',
  refinerApiKey: '',
  refinerModel: 'gemini-2.5-flash',
  refinerProviderLabel: '',
  refinerProviderConfigs: {},
};

export function quotaDayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function uid(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export class WorkbenchDB {
  private db!: SqlJsDatabase;
  private dbPath: string;
  private persistTimer: NodeJS.Timeout | null = null;

  constructor(dbPath?: string) {
    this.dbPath = dbPath || process.env.RUBRIC_DESK_DB_PATH || process.env.DECISION_DESK_DB_PATH || path.resolve(process.cwd(), 'data', 'materialdesk.sqlite');
  }

  async init(): Promise<void> {
    const SQL = await initSqlJs();
    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (fs.existsSync(this.dbPath)) {
      const fileBuffer = fs.readFileSync(this.dbPath);
      this.db = new SQL.Database(fileBuffer);
    } else {
      this.db = new SQL.Database();
    }
    this.migrate();
    if (!this.queryOne("SELECT k FROM app_settings WHERE k='review-activity'")) {
      this.backfillReviewActivity();
      this.exec("INSERT INTO app_settings (k,v) VALUES ('review-activity','1')");
    }
    if (!this.queryOne("SELECT k FROM app_settings WHERE k='validation-history'")) {
      // Old free-form runs retained totals only. Keep the last possible exposure date per template.
      const legacy = this.queryAll<{ k: string; v: string }>("SELECT k,v FROM app_settings WHERE k LIKE 'backtest:%'")
        .map(row => [row.k.slice(9), JSON.parse(row.v).at]);
      for (const row of this.queryAll<{ snapshot: string }>('SELECT snapshot FROM scheme_versions WHERE examples > 0')) {
        this.trackExamples((JSON.parse(row.snapshot) as ProcessingScheme).rules.flatMap(r => r.examples));
      }
      for (const w of this.listWorkspaces()) this.trackExamples(this.listRules(w.id).flatMap(r => r.examples));
      const repairs = this.queryAll<{ id: string; at: string; review: string }>(
        'SELECT r.scheme_id AS id,v.at,r.review FROM release_reviews r JOIN scheme_versions v ON r.scheme_id=v.scheme_id AND r.number=v.number')
        .filter(row => JSON.parse(row.review).repair).map(row => [row.id, row.at]);
      this.exec("INSERT INTO app_settings (k,v) VALUES ('validation-history',?)", [JSON.stringify({ legacy, repairs })]);
    }
    for (const scheme of this.listSchemes()) {
      if (!this.versionHead(scheme.id)) this.addVersion(scheme, '升级时的模板');
    }
    this.saveSync();
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS review_activity (
        kind TEXT NOT NULL, ref TEXT NOT NULL, at INTEGER NOT NULL,
        amount INTEGER NOT NULL DEFAULT 1, closed INTEGER NOT NULL DEFAULT 0,
        passed INTEGER NOT NULL DEFAULT 0, simulated INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(kind, ref)
      );
      CREATE INDEX IF NOT EXISTS idx_activity_at ON review_activity(at);
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        detected_structure TEXT,
        cloud_config_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS raw_sources (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        raw_content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS material_items (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        raw_source_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        title TEXT NOT NULL,
        primary_text TEXT NOT NULL,
        fields_json TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        item_order INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        last_error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS decision_rules (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        rule_key TEXT NOT NULL,
        name TEXT NOT NULL,
        question_type TEXT NOT NULL,
        instructions TEXT NOT NULL,
        noul_criteria_json TEXT,
        noul_threshold REAL,
        choice_criteria_json TEXT,
        score_criteria_json TEXT,
        examples_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS decision_results (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        rule_version INTEGER NOT NULL,
        question_type TEXT NOT NULL,
        noul_prob REAL,
        choice_value TEXT,
        score_value REAL,
        normalized_score REAL,
        confidence REAL NOT NULL,
        probabilities_json TEXT,
        legend_json TEXT,
        verdict_label TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        is_trial INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(item_id, rule_id)
      );

      CREATE TABLE IF NOT EXISTS human_reviews (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        override_verdict TEXT NOT NULL,
        status TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        UNIQUE(item_id, rule_id)
      );

      CREATE TABLE IF NOT EXISTS schemes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '通用',
        selected_fields_json TEXT NOT NULL,
        rules_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_stats (
        quota_day TEXT PRIMARY KEY,
        requests INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS validation_exclusions (fingerprint TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS holdouts (
        id TEXT PRIMARY KEY, info TEXT NOT NULL, cases_json TEXT NOT NULL, guards TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scheme_versions (
        scheme_id TEXT NOT NULL, number INTEGER NOT NULL, at TEXT NOT NULL, reason TEXT NOT NULL,
        examples INTEGER NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY(scheme_id, number)
      );
      CREATE TABLE IF NOT EXISTS release_reviews (
        scheme_id TEXT NOT NULL, number INTEGER NOT NULL, review TEXT NOT NULL,
        PRIMARY KEY (scheme_id, number)
      );
      CREATE TABLE IF NOT EXISTS validation_scores (
        scheme_id TEXT NOT NULL, set_id TEXT NOT NULL, base INTEGER NOT NULL, score TEXT NOT NULL,
        PRIMARY KEY(scheme_id, set_id, base)
      );
      CREATE TABLE IF NOT EXISTS version_rankings (
        scheme_id TEXT NOT NULL, set_id TEXT NOT NULL, mode TEXT NOT NULL, model TEXT NOT NULL,
        ranking TEXT NOT NULL, PRIMARY KEY(scheme_id, set_id, mode, model)
      );
      CREATE TABLE IF NOT EXISTS version_scores (
        scheme_id TEXT NOT NULL, number INTEGER NOT NULL, set_id TEXT NOT NULL, mode TEXT NOT NULL,
        model TEXT NOT NULL, at TEXT NOT NULL, correct INTEGER NOT NULL, size INTEGER NOT NULL,
        PRIMARY KEY(scheme_id, number, set_id, mode, model)
      );
      CREATE TABLE IF NOT EXISTS holdout_best (
        set_id TEXT NOT NULL, template_id TEXT NOT NULL, mode TEXT NOT NULL, model TEXT NOT NULL,
        correct INTEGER NOT NULL, score TEXT NOT NULL, rules TEXT NOT NULL, backup TEXT, restored_at TEXT,
        PRIMARY KEY (set_id, template_id, mode, model)
      );
      CREATE TABLE IF NOT EXISTS holdout_runs (
        set_id TEXT NOT NULL, report TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_holdout_runs ON holdout_runs(set_id);
      CREATE TABLE IF NOT EXISTS quick_history (
        id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, image TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_items_ws ON material_items(workspace_id, item_order);
      CREATE INDEX IF NOT EXISTS idx_rules_ws ON decision_rules(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_results_ws ON decision_results(workspace_id, item_id);
      CREATE INDEX IF NOT EXISTS idx_reviews_ws ON human_reviews(workspace_id, item_id);
    `);
    if (!this.queryAll<{ name: string }>('PRAGMA table_info(decision_rules)').some(c => c.name === 'template_source')) {
      this.db.run('ALTER TABLE decision_rules ADD COLUMN template_source TEXT');
    }
    if (!this.queryAll<{ name: string }>('PRAGMA table_info(human_reviews)').some(c => c.name === 'automatic')) {
      this.db.run('ALTER TABLE human_reviews ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0');
    }
    if (!this.queryAll<{ name: string }>('PRAGMA table_info(decision_results)').some(c => c.name === 'input_signature')) {
      this.db.run("ALTER TABLE decision_results ADD COLUMN input_signature TEXT NOT NULL DEFAULT ''");
    }
    if (!this.queryAll<{ name: string }>('PRAGMA table_info(human_reviews)').some(c => c.name === 'result_id')) {
      this.db.run('ALTER TABLE human_reviews ADD COLUMN result_id TEXT');
      this.db.run(`UPDATE human_reviews SET result_id = (
        SELECT id FROM decision_results d WHERE d.item_id = human_reviews.item_id
        AND d.rule_id = human_reviews.rule_id AND d.created_at <= human_reviews.updated_at
      )`);
    }
  }

  saveSync(): void {
    const data = this.db.export();
    const tmpPath = `${this.dbPath}.tmp`;
    fs.writeFileSync(tmpPath, Buffer.from(data));
    // Windows scanners can briefly lock either file. Keep replacement atomic.
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmpPath, this.dbPath);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || attempt >= 4 || (code !== 'EPERM' && code !== 'EBUSY')) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt);
      }
    }
  }

  private scheduleSave(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.saveSync();
      this.persistTimer = null;
    }, 150);
  }

  flush(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.saveSync();
  }

  private queryAll<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    const stmt = this.db.prepare(sql);
    stmt.bind(params as (string | number | Uint8Array | null)[]);
    const rows: T[] = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject() as T);
    }
    stmt.free();
    return rows;
  }

  private queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T | null {
    const rows = this.queryAll<T>(sql, params);
    return rows[0] ?? null;
  }

  private exec(sql: string, params: unknown[] = []): void {
    const stmt = this.db.prepare(sql);
    stmt.run(params as (string | number | Uint8Array | null)[]);
    stmt.free();
    this.scheduleSave();
  }

  reviewContributions(now = new Date()): ReviewContribution[] {
    return ([7, 30] as const).map(days => {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1);
      const counts = { days, quick: 0, batch: 0, daily: 0, samples: 0, closed: 0, passed: 0, simulated: 0 };
      const rows = this.queryAll<{ kind: 'quick' | 'batch' | 'daily' | 'samples'; amount: number;
        closed: number; passed: number; simulated: number }>(
        `SELECT kind, SUM(amount) amount, SUM(closed) closed, SUM(passed) passed, SUM(simulated) simulated
         FROM review_activity WHERE at BETWEEN ? AND ? GROUP BY kind`, [start.getTime(), now.getTime()]);
      for (const row of rows) {
        counts[row.kind] = row.amount;
        counts.closed += row.closed;
        counts.passed += row.passed;
        counts.simulated += row.simulated;
      }
      return counts;
    });
  }

  private trackReview(kind: 'quick' | 'batch', item: string, at: number) {
    if (!Number.isFinite(at) || at > Date.now()) return;
    // Only the latest manual answer is needed for distinct material counts in both windows.
    this.exec(`INSERT INTO review_activity(kind,ref,at) VALUES (?,?,?)
      ON CONFLICT(kind,ref) DO UPDATE SET at=MAX(at,excluded.at)`, [kind, sha256(item), at]);
  }

  private trackQuick(record: QuickRecord) {
    if (!record.reviewedAt) return;
    let latest = -Infinity;
    for (const [i, result] of record.results.entries()) {
      const rule = record.template.rules[i];
      const time = Date.parse(record.reviewedAt[result.ruleId]);
      if (time > latest && time <= Date.now() && !result.isTrial && rule &&
          reviewedAnswer(rule, result, record.reviews[result.ruleId])) latest = time;
    }
    if (Number.isFinite(latest)) this.trackReview('quick', record.id, latest);
  }

  private trackBatchReviews(id?: string) {
    const rows = this.queryAll<{ item: string; at: string }>(
      `SELECT h.item_id item, MAX(h.updated_at) at FROM human_reviews h
       JOIN decision_results d ON d.id=h.result_id AND d.workspace_id=h.workspace_id
       WHERE h.automatic=0 AND d.is_trial=0 AND (h.status='approved' OR
         (h.status='overridden' AND TRIM(h.override_verdict)<>''))
         ${id ? 'AND h.id=?' : ''} GROUP BY h.item_id`, id ? [id] : []);
    for (const row of rows) this.trackReview('batch', row.item, Date.parse(row.at));
  }

  private trackDaily({ date, completed }: ReturnType<WorkbenchDB['dailyReviews']>) {
    if (!completed.length) return;
    this.exec(`INSERT OR REPLACE INTO review_activity(kind,ref,at,amount) VALUES ('daily',?,?,?)`,
      [date, Date.parse(date + 'T00:00:00'), completed.length]);
  }

  private trackSupplement(set: HoldoutInfo, at: number, before: Map<string, number>, review: ReleaseReview,
    final = true) {
    let added = 0;
    let closed = 0;
    for (const q of review.critical ?? []) {
      const need = (q.minSamples ?? 1) - (before.get(q.key) ?? 0);
      if (need <= 0) continue;
      const remaining = Math.max(0, (q.minSamples ?? 1) - (q.samples ?? q.size));
      added += Math.max(0, need - remaining);
      if (!remaining) closed++;
    }
    if (!added || !Number.isFinite(at)) return;
    const passed = final && !releaseIssue(review);
    this.exec(`INSERT OR IGNORE INTO review_activity(kind,ref,at,amount,closed,passed,simulated)
      VALUES ('samples',?,?,?,?,?,?)`, [set.id, at, added, closed, Number(passed), Number(passed && review.mode === 'mock')]);
  }

  private backfillReviewActivity() {
    for (const record of this.listQuick()) this.trackQuick(record);
    this.trackBatchReviews();
    this.trackDaily(this.dailyReviews());
    // Older supplements were appended to the candidate's validation sets in order.
    // Require the matching version, paired score and generated set position, not just its name.
    const sets = new Map(this.listHoldouts().map(set => [set.id, set]));
    for (const scheme of this.listSchemes()) {
      for (const { number, review, at } of this.listVersions(scheme.id)) {
        if (!review?.critical?.length) continue;
        const questions = review.critical;
        for (let i = review.sets.length - 1; i > 0; i--) {
          const set = sets.get(review.sets[i]);
          if (!set || set.templateId !== scheme.id || set.purpose !== 'validation' ||
              set.name !== 'V' + number + ' 补充验证 · 第 ' + (i + 1) + ' 套' || set.createdAt < at) break;
          const score = this.validationScores(scheme.id, set.id).find(s => s.target === number && s.base === review.base);
          if (!score || score.size !== set.size || score.at < set.createdAt) break;
          const cases = this.holdoutCases(set.id);
          const before = new Map(questions.map(q => [q.key, (q.samples ?? q.size) -
            new Set(cases.filter(c => c.key === q.key).map(c => c.sample.materialGroup ?? c.sample.id)).size]));
          if (cases.length !== set.size || [...before.values()].some(n => n < 0)) break;
          this.trackSupplement(set, Date.parse(set.createdAt), before, review, i === review.sets.length - 1);
          for (const q of questions) q.samples = before.get(q.key);
        }
      }
    }
  }

  dailyReviews(): { date: string; limit: number; completed: string[]; tasks: { item: string; results: string[]; started?: boolean }[] } {
    const row = this.queryOne<{ v: string }>("SELECT v FROM app_settings WHERE k='daily-reviews'");
    return row ? JSON.parse(row.v) : { date: '', limit: 10, completed: [], tasks: [] };
  }

  saveDailyReviews(value: ReturnType<WorkbenchDB['dailyReviews']>) {
    this.trackDaily(value);
    this.exec("INSERT OR REPLACE INTO app_settings (k,v) VALUES ('daily-reviews',?)", [JSON.stringify(value)]);
    this.saveSync();
  }

  getLocalePreference(): string | null {
    const row = this.queryOne<{ v: string }>("SELECT v FROM app_settings WHERE k='ui-locale'");
    return row?.v ?? null;
  }

  saveLocalePreference(value: string): void {
    this.exec("INSERT OR REPLACE INTO app_settings (k,v) VALUES ('ui-locale',?)", [value]);
    this.saveSync();
  }

  getSettings(): AppSettings {
    const row = this.queryOne<{ v: string }>('SELECT v FROM app_settings WHERE k = ?', ['main']);
    if (!row) return { ...DEFAULT_SETTINGS };
    try {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(row.v) };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  saveSettings(partial: Partial<AppSettings>): AppSettings {
    const next = { ...this.getSettings(), ...partial };
    this.exec('INSERT OR REPLACE INTO app_settings (k, v) VALUES (?, ?)', ['main', JSON.stringify(next)]);
    this.saveSync();
    return next;
  }

  addUsage(inputTokens: number, requests = 1): void {
    const day = quotaDayStr();
    const existing = this.queryOne<{ requests: number; input_tokens: number }>(
      'SELECT requests, input_tokens FROM usage_stats WHERE quota_day = ?',
      [day],
    );
    if (existing) {
      this.exec(
        'UPDATE usage_stats SET requests = requests + ?, input_tokens = input_tokens + ? WHERE quota_day = ?',
        [requests, inputTokens, day],
      );
    } else {
      this.exec('INSERT INTO usage_stats (quota_day, requests, input_tokens) VALUES (?, ?, ?)', [
        day,
        requests,
        inputTokens,
      ]);
    }
  }

  getUsageTotals(): {
    quotaDay: string;
    todayRequests: number;
    todayInputTokens: number;
    totalRequests: number;
    totalInputTokens: number;
  } {
    const day = quotaDayStr();
    const today = this.queryOne<{ requests: number; input_tokens: number }>(
      'SELECT requests, input_tokens FROM usage_stats WHERE quota_day = ?',
      [day],
    );
    const total = this.queryOne<{ requests: number; input_tokens: number }>(
      'SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(input_tokens), 0) AS input_tokens FROM usage_stats',
    );
    return {
      quotaDay: day,
      todayRequests: Number(today?.requests ?? 0),
      todayInputTokens: Number(today?.input_tokens ?? 0),
      totalRequests: Number(total?.requests ?? 0),
      totalInputTokens: Number(total?.input_tokens ?? 0),
    };
  }

  listWorkspaces(): WorkspaceSummary[] {
    const rows = this.queryAll<Record<string, unknown>>(
      'SELECT * FROM workspaces ORDER BY updated_at DESC',
    );
    return rows.map((r) => this.hydrateWorkspaceSummary(r));
  }

  getWorkspace(id: string): WorkspaceSummary | null {
    const row = this.queryOne<Record<string, unknown>>('SELECT * FROM workspaces WHERE id = ?', [id]);
    return row ? this.hydrateWorkspaceSummary(row) : null;
  }

  private hydrateWorkspaceSummary(r: Record<string, unknown>): WorkspaceSummary {
    const id = String(r.id);
    const itemStats = this.queryOne<{ total: number; done: number; failed: number }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
              SUM(CASE WHEN status IN ('failed','blocked') THEN 1 ELSE 0 END) AS failed
       FROM material_items WHERE workspace_id = ?`,
      [id],
    );
    const ruleStats = this.queryOne<{ total: number }>(
      'SELECT COUNT(*) AS total FROM decision_rules WHERE workspace_id = ?',
      [id],
    );
    return {
      id,
      name: String(r.name),
      description: String(r.description ?? ''),
      detectedStructure: (r.detected_structure as DetectedStructure | null) ?? null,
      cloudConfig: JSON.parse(String(r.cloud_config_json || JSON.stringify(DEFAULT_CLOUD_CONFIG))),
      itemCount: Number(itemStats?.total ?? 0),
      ruleCount: Number(ruleStats?.total ?? 0),
      doneCount: Number(itemStats?.done ?? 0),
      failedCount: Number(itemStats?.failed ?? 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  createWorkspace(name: string, description = ''): WorkspaceSummary {
    const now = new Date().toISOString();
    const id = uid('ws');
    this.exec(
      `INSERT INTO workspaces (id, name, description, detected_structure, cloud_config_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, name.trim() || '未命名工作区', description, null, JSON.stringify(DEFAULT_CLOUD_CONFIG), now, now],
    );
    this.saveSync();
    return this.getWorkspace(id)!;
  }

  updateWorkspace(
    id: string,
    patch: Partial<{
      name: string;
      description: string;
      detectedStructure: DetectedStructure | null;
      cloudConfig: CloudFieldConfig;
    }>,
  ): WorkspaceSummary | null {
    const cur = this.getWorkspace(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    this.exec(
      `UPDATE workspaces SET name = ?, description = ?, detected_structure = ?, cloud_config_json = ?, updated_at = ?
       WHERE id = ?`,
      [
        patch.name ?? cur.name,
        patch.description ?? cur.description,
        patch.detectedStructure !== undefined ? patch.detectedStructure : cur.detectedStructure,
        JSON.stringify(patch.cloudConfig ?? cur.cloudConfig),
        now,
        id,
      ],
    );
    this.saveSync();
    return this.getWorkspace(id);
  }

  deleteWorkspace(id: string): boolean {
    const cur = this.getWorkspace(id);
    if (!cur) return false;
    this.exec('DELETE FROM human_reviews WHERE workspace_id = ?', [id]);
    this.exec('DELETE FROM decision_results WHERE workspace_id = ?', [id]);
    this.exec('DELETE FROM decision_rules WHERE workspace_id = ?', [id]);
    this.exec('DELETE FROM material_items WHERE workspace_id = ?', [id]);
    this.exec('DELETE FROM raw_sources WHERE workspace_id = ?', [id]);
    this.exec('DELETE FROM workspaces WHERE id = ?', [id]);
    this.saveSync();
    return true;
  }

  saveRawSource(input: Omit<RawSourceRecord, 'id' | 'contentHash' | 'createdAt'>): RawSourceRecord {
    const now = new Date().toISOString();
    const id = uid('raw');
    const contentHash = sha256(input.rawContent);
    this.exec(
      `INSERT INTO raw_sources (id, workspace_id, kind, name, relative_path, mime_type, byte_size, raw_content, content_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.workspaceId,
        input.kind,
        input.name,
        input.relativePath,
        input.mimeType,
        input.byteSize,
        input.rawContent,
        contentHash,
        now,
      ],
    );
    return { ...input, id, contentHash, createdAt: now };
  }

  listRawSources(workspaceId: string): Array<Omit<RawSourceRecord, 'rawContent'> & { preview: string }> {
    const rows = this.queryAll<Record<string, unknown>>(
      'SELECT * FROM raw_sources WHERE workspace_id = ? ORDER BY created_at DESC',
      [workspaceId],
    );
    return rows.map((r) => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      kind: r.kind as RawSourceRecord['kind'],
      name: String(r.name),
      relativePath: String(r.relative_path),
      mimeType: String(r.mime_type),
      byteSize: Number(r.byte_size),
      contentHash: String(r.content_hash),
      createdAt: String(r.created_at),
      preview: String(r.raw_content).slice(0, 160),
    }));
  }

  getRawSource(workspaceId: string, rawId: string): RawSourceRecord | null {
    const r = this.queryOne<Record<string, unknown>>(
      'SELECT * FROM raw_sources WHERE workspace_id = ? AND id = ?',
      [workspaceId, rawId],
    );
    if (!r) return null;
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      kind: r.kind as RawSourceRecord['kind'],
      name: String(r.name),
      relativePath: String(r.relative_path),
      mimeType: String(r.mime_type),
      byteSize: Number(r.byte_size),
      rawContent: String(r.raw_content),
      contentHash: String(r.content_hash),
      createdAt: String(r.created_at),
    };
  }

  insertMaterialItems(
    workspaceId: string,
    sourceIds: string | string[],
    items: Array<{
      sourceIndex?: number;
      sourceKind: MaterialItem['sourceKind'];
      sourcePath: string;
      mimeType: string;
      title: string;
      primaryText: string;
      fields: Record<string, string>;
      attachments: MaterialItem['attachments'];
    }>,
  ): MaterialItem[] {
    const now = new Date().toISOString();
    const maxRow = this.queryOne<{ max_order: number }>(
      'SELECT COALESCE(MAX(item_order), 0) AS max_order FROM material_items WHERE workspace_id = ?',
      [workspaceId],
    );
    let order = Number(maxRow?.max_order ?? 0);
    const created: MaterialItem[] = [];

    for (const item of items) {
      const rawSourceId = typeof sourceIds === 'string' ? sourceIds : sourceIds[item.sourceIndex ?? 0];
      order += 1;
      const id = uid('item');
      const contentHash = sha256(
        JSON.stringify({ title: item.title, primaryText: item.primaryText, fields: item.fields }),
      );
      this.exec(
        `INSERT INTO material_items
         (id, workspace_id, raw_source_id, source_kind, source_path, mime_type, title, primary_text, fields_json, attachments_json, content_hash, item_order, status, last_error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', ?)`,
        [
          id,
          workspaceId,
          rawSourceId,
          item.sourceKind,
          item.sourcePath,
          item.mimeType,
          item.title,
          item.primaryText,
          JSON.stringify(item.fields),
          JSON.stringify(item.attachments),
          contentHash,
          order,
          now,
        ],
      );
      created.push({
        id,
        workspaceId,
        rawSourceId,
        sourceKind: item.sourceKind,
        sourcePath: item.sourcePath,
        mimeType: item.mimeType,
        title: item.title,
        primaryText: item.primaryText,
        fields: item.fields,
        attachments: item.attachments,
        contentHash,
        itemOrder: order,
        status: 'pending',
        lastError: '',
        createdAt: now,
      });
    }
    this.saveSync();
    return created;
  }

  listMaterialItems(workspaceId: string): MaterialItem[] {
    const rows = this.queryAll<Record<string, unknown>>(
      'SELECT * FROM material_items WHERE workspace_id = ? ORDER BY item_order ASC',
      [workspaceId],
    );
    return rows.map((r) => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      rawSourceId: String(r.raw_source_id),
      sourceKind: r.source_kind as MaterialItem['sourceKind'],
      sourcePath: String(r.source_path),
      mimeType: String(r.mime_type),
      title: String(r.title),
      primaryText: String(r.primary_text),
      fields: JSON.parse(String(r.fields_json || '{}')),
      attachments: JSON.parse(String(r.attachments_json || '[]')),
      contentHash: String(r.content_hash),
      itemOrder: Number(r.item_order),
      status: r.status as MaterialItem['status'],
      lastError: String(r.last_error ?? ''),
      createdAt: String(r.created_at),
    }));
  }

  getMaterialItem(itemId: string): MaterialItem | null {
    const r = this.queryOne<Record<string, unknown>>('SELECT * FROM material_items WHERE id = ?', [itemId]);
    if (!r) return null;
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      rawSourceId: String(r.raw_source_id),
      sourceKind: r.source_kind as MaterialItem['sourceKind'],
      sourcePath: String(r.source_path),
      mimeType: String(r.mime_type),
      title: String(r.title),
      primaryText: String(r.primary_text),
      fields: JSON.parse(String(r.fields_json || '{}')),
      attachments: JSON.parse(String(r.attachments_json || '[]')),
      contentHash: String(r.content_hash),
      itemOrder: Number(r.item_order),
      status: r.status as MaterialItem['status'],
      lastError: String(r.last_error ?? ''),
      createdAt: String(r.created_at),
    };
  }

  updateItemStatus(itemId: string, status: MaterialItem['status'], lastError = ''): void {
    this.exec('UPDATE material_items SET status = ?, last_error = ? WHERE id = ?', [
      status,
      lastError,
      itemId,
    ]);
  }

  beginRerun(itemId: string, signature: string): void {
    this.exec("UPDATE decision_results SET input_signature = '' WHERE item_id = ? AND input_signature = ?", [itemId, signature]);
    this.updateItemStatus(itemId, 'pending');
  }

  listRules(workspaceId: string, enabledOnly = false): DecisionRule[] {
    const sql = enabledOnly
      ? 'SELECT * FROM decision_rules WHERE workspace_id = ? AND enabled = 1 ORDER BY created_at ASC'
      : 'SELECT * FROM decision_rules WHERE workspace_id = ? ORDER BY created_at ASC';
    const rows = this.queryAll<Record<string, unknown>>(sql, [workspaceId]);
    return rows.map((r) => this.hydrateRule(r));
  }

  private hydrateRule(r: Record<string, unknown>): DecisionRule {
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      key: String(r.rule_key),
      templateSource: r.template_source && Number(r.version) === 1 ? JSON.parse(String(r.template_source)) : undefined,
      name: String(r.name),
      questionType: r.question_type as DecisionRule['questionType'],
      instructions: String(r.instructions),
      noulCriteria: r.noul_criteria_json ? JSON.parse(String(r.noul_criteria_json)) : undefined,
      noulThreshold: r.noul_threshold != null ? Number(r.noul_threshold) : 0.5,
      choiceCriteria: r.choice_criteria_json ? JSON.parse(String(r.choice_criteria_json)) : undefined,
      scoreCriteria: r.score_criteria_json ? JSON.parse(String(r.score_criteria_json)) : undefined,
      examples: JSON.parse(String(r.examples_json || '[]')),
      enabled: Boolean(r.enabled),
      version: Number(r.version ?? 1),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  createRule(
    workspaceId: string,
    input: Omit<DecisionRule, 'id' | 'workspaceId' | 'key' | 'version' | 'createdAt' | 'updatedAt'> & {
      key?: string;
    },
    source?: DecisionRule['templateSource'],
  ): DecisionRule {
    const now = new Date().toISOString();
    this.trackExamples(input.examples ?? []);
    const id = uid('rule');
    let cleanKey = (input.key || id)
      .replace(/[^A-Za-z0-9_-]/g, '_')
      .slice(0, 64);
    if (this.queryOne('SELECT id FROM decision_rules WHERE workspace_id = ? AND rule_key = ?', [workspaceId, cleanKey])) {
      cleanKey = id;
    }
    this.exec(
      `INSERT INTO decision_rules
       (id, workspace_id, rule_key, name, question_type, instructions, noul_criteria_json, noul_threshold, choice_criteria_json, score_criteria_json, examples_json, enabled, version, created_at, updated_at, template_source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      [
        id,
        workspaceId,
        cleanKey,
        input.name,
        input.questionType,
        input.instructions,
        input.noulCriteria ? JSON.stringify(input.noulCriteria) : null,
        input.noulThreshold ?? 0.5,
        input.choiceCriteria ? JSON.stringify(input.choiceCriteria) : null,
        input.scoreCriteria ? JSON.stringify(input.scoreCriteria) : null,
        JSON.stringify(input.examples ?? []),
        input.enabled === false ? 0 : 1,
        now,
        now,
        source ? JSON.stringify(source) : null,
      ],
    );
    this.saveSync();
    return this.hydrateRule(
      this.queryOne<Record<string, unknown>>('SELECT * FROM decision_rules WHERE id = ?', [id])!,
    );
  }

  updateRule(
    ruleId: string,
    patch: Partial<Omit<DecisionRule, 'id' | 'workspaceId' | 'createdAt'>>,
  ): DecisionRule | null {
    const row = this.queryOne<Record<string, unknown>>('SELECT * FROM decision_rules WHERE id = ?', [ruleId]);
    if (!row) return null;
    const cur = this.hydrateRule(row);
    const now = new Date().toISOString();
    const bumpVersion =
      patch.noulThreshold !== undefined ||
      patch.instructions !== undefined ||
      patch.questionType !== undefined ||
      patch.noulCriteria !== undefined ||
      patch.choiceCriteria !== undefined ||
      patch.scoreCriteria !== undefined ||
      patch.examples !== undefined;
    if (patch.examples) this.trackExamples(patch.examples);
    const nextVersion = bumpVersion ? cur.version + 1 : cur.version;
    this.exec(
      `UPDATE decision_rules
       SET name = ?, question_type = ?, instructions = ?, noul_criteria_json = ?, noul_threshold = ?,
           choice_criteria_json = ?, score_criteria_json = ?, examples_json = ?, enabled = ?, version = ?, updated_at = ?
       WHERE id = ?`,
      [
        patch.name ?? cur.name,
        patch.questionType ?? cur.questionType,
        patch.instructions ?? cur.instructions,
        (patch.noulCriteria !== undefined ? patch.noulCriteria : cur.noulCriteria)
          ? JSON.stringify(patch.noulCriteria !== undefined ? patch.noulCriteria : cur.noulCriteria)
          : null,
        patch.noulThreshold ?? cur.noulThreshold ?? 0.5,
        (patch.choiceCriteria !== undefined ? patch.choiceCriteria : cur.choiceCriteria)
          ? JSON.stringify(patch.choiceCriteria !== undefined ? patch.choiceCriteria : cur.choiceCriteria)
          : null,
        (patch.scoreCriteria !== undefined ? patch.scoreCriteria : cur.scoreCriteria)
          ? JSON.stringify(patch.scoreCriteria !== undefined ? patch.scoreCriteria : cur.scoreCriteria)
          : null,
        JSON.stringify(patch.examples ?? cur.examples),
        (patch.enabled ?? cur.enabled) ? 1 : 0,
        nextVersion,
        now,
        ruleId,
      ],
    );
    this.saveSync();
    return this.hydrateRule(
      this.queryOne<Record<string, unknown>>('SELECT * FROM decision_rules WHERE id = ?', [ruleId])!,
    );
  }

  deleteRule(ruleId: string): void {
    this.exec('DELETE FROM decision_rules WHERE id = ?', [ruleId]);
    this.exec('DELETE FROM decision_results WHERE rule_id = ?', [ruleId]);
    this.exec('DELETE FROM human_reviews WHERE rule_id = ?', [ruleId]);
    this.saveSync();
  }

  getEvaluatedRuleVersions(itemId: string, signature: string): Map<string, number> {
    const rows = this.queryAll<{ rule_id: string; rule_version: number }>(
      'SELECT rule_id, rule_version FROM decision_results WHERE item_id = ? AND input_signature = ?',
      [itemId, signature],
    );
    const map = new Map<string, number>();
    for (const r of rows) {
      map.set(r.rule_id, Number(r.rule_version));
    }
    return map;
  }

  promoteTrialResults(itemId: string, signature: string, rules: Array<{ id: string; version: number }>): void {
    let changed = false;
    for (const rule of rules) {
      this.exec(
        'UPDATE decision_results SET is_trial = 0 WHERE item_id = ? AND rule_id = ? AND rule_version = ? AND input_signature = ? AND is_trial = 1',
        [itemId, rule.id, rule.version, signature],
      );
      if (this.db.getRowsModified() > 0) changed = true;
    }
    this.exec(
      "UPDATE material_items SET status = 'done', last_error = '' WHERE id = ? AND status != 'done'",
      [itemId],
    );
    if (this.db.getRowsModified() > 0) changed = true;
    if (changed) this.saveSync();
  }

  saveDecisionResults(results: Array<Omit<DecisionResult, 'id' | 'createdAt'>>): void {
    const now = new Date().toISOString();
    for (const res of results) {
      const id = uid('res');
      this.exec(
        `INSERT OR REPLACE INTO decision_results
         (id, workspace_id, item_id, rule_id, rule_version, question_type, noul_prob, choice_value, score_value, normalized_score, confidence, probabilities_json, legend_json, verdict_label, model, input_tokens, is_trial, created_at, input_signature)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          res.workspaceId,
          res.itemId,
          res.ruleId,
          res.ruleVersion,
          res.questionType,
          res.noulProb ?? null,
          res.choiceValue ?? null,
          res.scoreValue ?? null,
          res.normalizedScore ?? null,
          res.confidence,
          res.probabilities ? JSON.stringify(res.probabilities) : null,
          res.legend ? JSON.stringify(res.legend) : null,
          res.verdictLabel,
          res.model,
          res.inputTokens,
          res.isTrial ? 1 : 0,
          now,
          res.inputSignature ?? '',
        ],
      );
    }
    this.saveSync();
  }

  listDecisionResults(workspaceId: string): DecisionResult[] {
    const rows = this.queryAll<Record<string, unknown>>(
      `SELECT d.* FROM decision_results d JOIN decision_rules r
       ON d.rule_id = r.id AND d.rule_version = r.version
       WHERE d.workspace_id = ? ORDER BY d.created_at DESC`,
      [workspaceId],
    );
    return rows.map((r) => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      itemId: String(r.item_id),
      ruleId: String(r.rule_id),
      ruleVersion: Number(r.rule_version),
      questionType: r.question_type as DecisionResult['questionType'],
      noulProb: r.noul_prob != null ? Number(r.noul_prob) : undefined,
      choiceValue: r.choice_value != null ? String(r.choice_value) : undefined,
      scoreValue: r.score_value != null ? Number(r.score_value) : undefined,
      normalizedScore: r.normalized_score != null ? Number(r.normalized_score) : undefined,
      confidence: Number(r.confidence),
      probabilities: r.probabilities_json ? JSON.parse(String(r.probabilities_json)) : undefined,
      legend: r.legend_json ? JSON.parse(String(r.legend_json)) : undefined,
      verdictLabel: String(r.verdict_label),
      model: String(r.model),
      inputTokens: Number(r.input_tokens ?? 0),
      isTrial: Boolean(r.is_trial),
      createdAt: String(r.created_at),
    }));
  }

  saveHumanReview(input: Omit<HumanReview, 'id' | 'updatedAt'>): HumanReview {
    const saved = this.writeHumanReview(input);
    this.saveSync();
    return saved;
  }

  saveHumanReviews(inputs: Omit<HumanReview, 'id' | 'updatedAt'>[]) {
    this.db.run('BEGIN');
    try {
      for (const input of inputs) this.writeHumanReview(input);
      this.db.run('COMMIT');
    } catch (err) {
      this.db.run('ROLLBACK');
      throw err;
    }
    this.saveSync();
  }

  private writeHumanReview(input: Omit<HumanReview, 'id' | 'updatedAt'>): HumanReview {
    const now = new Date().toISOString();
    const id = uid('rev');
    this.exec(
      `INSERT OR REPLACE INTO human_reviews (id, workspace_id, item_id, rule_id, override_verdict, status, note, updated_at, automatic, result_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT id FROM decision_results WHERE item_id = ? AND rule_id = ?))`,
      [id, input.workspaceId, input.itemId, input.ruleId, input.overrideVerdict, input.status, input.note, now, input.automatic ? 1 : 0, input.itemId, input.ruleId],
    );
    if (!input.automatic && input.status !== 'flagged') this.trackBatchReviews(id);
    return { ...input, id, updatedAt: now };
  }

  listHumanReviews(workspaceId: string): HumanReview[] {
    const rows = this.queryAll<Record<string, unknown>>(
      `SELECT h.* FROM human_reviews h JOIN decision_results d ON h.result_id = d.id
       JOIN decision_rules r ON d.rule_id = r.id AND d.rule_version = r.version
       WHERE h.workspace_id = ? ORDER BY h.updated_at DESC`,
      [workspaceId],
    );
    return rows.map((r) => ({
      id: String(r.id),
      workspaceId: String(r.workspace_id),
      itemId: String(r.item_id),
      ruleId: String(r.rule_id),
      overrideVerdict: String(r.override_verdict),
      status: r.status as HumanReview['status'],
      automatic: Boolean(r.automatic),
      note: String(r.note ?? ''),
      updatedAt: String(r.updated_at),
    }));
  }

  saveQuick(record: QuickRecord): void {
    this.trackQuick(record);
    const { image, ...snapshot } = record;
    this.exec(`INSERT INTO quick_history (id, snapshot, image, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot`,
      [record.id, JSON.stringify(snapshot), image ?? null, record.createdAt]);
    this.saveSync();
  }

  linkedWorkspaces(): string[] {
    return this.queryAll<{ workspace_id: string }>(
      'SELECT DISTINCT workspace_id FROM decision_rules WHERE template_source IS NOT NULL AND version = 1',
    ).map(row => row.workspace_id);
  }

  listQuick(): QuickRecord[] {
    return this.queryAll<{ snapshot: string }>('SELECT snapshot FROM quick_history ORDER BY created_at DESC')
      .map(row => JSON.parse(row.snapshot));
  }

  getQuick(id: string): QuickRecord | undefined {
    const row = this.queryOne<{ snapshot: string; image: string }>('SELECT snapshot, image FROM quick_history WHERE id = ?', [id]);
    return row && { ...JSON.parse(row.snapshot), image: row.image ?? undefined };
  }

  deleteQuick(id: string): void {
    this.exec('DELETE FROM quick_history WHERE id = ?', [id]);
    this.saveSync();
  }

  listSchemes(): ProcessingScheme[] {
    const rows = this.queryAll<Record<string, unknown>>('SELECT * FROM schemes ORDER BY updated_at DESC');
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      category: String(r.category ?? '通用'),
      selectedFields: JSON.parse(String(r.selected_fields_json || '[]')),
      rules: JSON.parse(String(r.rules_json || '[]')),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  versionHead(id: string): number {
    return this.queryOne<{ number: number }>(
      'SELECT number FROM scheme_versions WHERE scheme_id=? ORDER BY number DESC LIMIT 1', [id])?.number ?? 0;
  }

  listVersions(id: string): SchemeVersion[] {
    const rows = this.queryAll<SchemeVersion & { review_json: string | null }>(
      `SELECT v.number, v.at, v.reason, v.examples, r.review AS review_json FROM scheme_versions v
       LEFT JOIN release_reviews r ON r.scheme_id=v.scheme_id AND r.number=v.number
       WHERE v.scheme_id=? ORDER BY v.number DESC`, [id]);
    return rows.map(({ review_json, ...version }) =>
      review_json ? { ...version, review: JSON.parse(review_json) } : version);
  }

  versionReview(id: string, number: number): ReleaseReview | undefined {
    const row = this.queryOne<{ review: string }>(
      'SELECT review FROM release_reviews WHERE scheme_id=? AND number=?', [id, number]);
    if (!row) return;
    const review: ReleaseReview = JSON.parse(row.review);
    // Earlier candidates saved the baseline only in their paired validation reports.
    if (review.size && review.before === undefined) {
      const scores = this.queryAll<{ score: string }>(
        'SELECT score FROM validation_scores WHERE scheme_id=? AND base=?', [id, number - 1])
        .map(s => JSON.parse(s.score) as ValidationScore);
      if (scores.length === review.sets.length && review.sets.every(key => scores.some(s => s.setId === key)) &&
          scores.every(s => s.base === review.base && (s.target ?? s.base + 1) === number &&
            s.mode === review.mode && s.model === review.model && Number.isSafeInteger(s.before) && s.before >= 0 && s.before <= s.size) &&
          scores.reduce((n, s) => n + s.size, 0) === review.size && scores.reduce((n, s) => n + s.after, 0) === review.correct) {
        review.before = scores.reduce((n, s) => n + s.before, 0);
      }
    }
    return review;
  }

  // Match the snapshot at use time, before any asynchronous model call.
  sourceVersion(id: unknown, rules: ProcessingScheme['rules'], updatedAt?: string) {
    if (typeof id !== 'string' || !Array.isArray(rules)) return;
    const active = this.listVersions(id).find(v => !v.review || v.review.published);
    if (!active || (updatedAt && active.at !== updatedAt)) return;
    const snapshot = this.versionSnapshot(id, active.number);
    if (snapshot && isDeepStrictEqual(snapshot.rules.filter(r => r.enabled), rules.filter(r => r.enabled))) {
      return active.number;
    }
  }

  warningThreshold(id: string) {
    const row = this.queryOne<{ v: string }>('SELECT v FROM app_settings WHERE k=?', ['warning:' + id]);
    return row ? Number(row.v) : 90;
  }

  warningSamples(id: string) {
    const row = this.queryOne<{ v: string }>('SELECT v FROM app_settings WHERE k=?', ['warning-samples:' + id]);
    return row ? Number(row.v) : 10;
  }

  declineSettings(id: string): DeclineSettings {
    const row = this.queryOne<{ v: string }>('SELECT v FROM app_settings WHERE k=?', ['decline:' + id]);
    return row ? JSON.parse(row.v) : { points: 10, minSamples: 100 };
  }

  setWarningThreshold(id: string, minimum: number, minSamples = this.warningSamples(id), decline?: DeclineSettings) {
    if (decline) {
      this.exec('INSERT OR REPLACE INTO app_settings (k, v) VALUES (?, ?)',
        ['decline:' + id, JSON.stringify({ points: decline.points, minSamples: decline.minSamples })]);
    }
    this.exec('INSERT OR REPLACE INTO app_settings (k, v) VALUES (?, ?)', ['warning-samples:' + id, String(minSamples)]);
    this.exec('INSERT OR REPLACE INTO app_settings (k, v) VALUES (?, ?)', ['warning:' + id, String(minimum)]);
    this.saveSync();
  }

  isCandidateInput(id: unknown, rules: ProcessingScheme['rules']) {
    if (typeof id !== 'string' || !Array.isArray(rules)) return false;
    const versions = this.listVersions(id);
    const pending = versions.filter(v => v.review && !v.review.published);
    if (!pending.length) return false;
    const enabled = rules.filter(r => r?.enabled);
    const matches = (v: SchemeVersion) => isDeepStrictEqual(
      this.versionSnapshot(id, v.number)?.rules.filter(r => r.enabled), enabled);
    return pending.some(matches) && !versions.some(v => (!v.review || v.review.published) && matches(v));
  }

  stageCandidate(template: ProcessingScheme, review: ReleaseReview) {
    const number = this.versionHead(template.id) + 1;
    this.db.run('BEGIN');
    try {
      const updatedAt = new Date(Math.max(Date.now(), Date.parse(template.updatedAt) + 1)).toISOString();
      this.addVersion({ ...template, updatedAt }, (review.repair ? '修复准确率下滑' : '优化判断标准') + ' · 基于 V' + review.base);
      this.exec('INSERT INTO release_reviews (scheme_id, number, review) VALUES (?, ?, ?)',
        [template.id, number, JSON.stringify(review)]);
      this.db.run('COMMIT');
    } catch (e) {
      this.db.run('ROLLBACK');
      throw e;
    }
    this.saveSync();
  }

  publishCandidate(id: string, number: number) {
    const review = this.versionReview(id, number);
    const candidate = this.versionSnapshot(id, number);
    if (!review || review.published || !candidate || this.versionHead(id) !== number ||
        releaseIssue(review)) return false;
    const current = this.listSchemes().find(s => s.id === id);
    if (!current || current.updatedAt !== this.versionSnapshot(id, review.base)?.updatedAt) return false;
    const published = new Date().toISOString();
    this.db.run('BEGIN');
    try {
      this.exec('UPDATE schemes SET rules_json=?, updated_at=? WHERE id=?',
        [JSON.stringify(candidate.rules), candidate.updatedAt, id]);
      this.exec('UPDATE release_reviews SET review=? WHERE scheme_id=? AND number=?',
        [JSON.stringify({ ...review, published }), id, number]);
      this.db.run('COMMIT');
    } catch (e) {
      this.db.run('ROLLBACK');
      throw e;
    }
    this.saveSync();
    return true;
  }

  versionSnapshot(id: string, number: number): ProcessingScheme | undefined {
    const row = this.queryOne<{ snapshot: string }>(
      'SELECT snapshot FROM scheme_versions WHERE scheme_id=? AND number=?', [id, number]);
    return row ? JSON.parse(row.snapshot) : undefined;
  }

  versionDetail(id: string, number: number): VersionDetail | undefined {
    const template = this.versionSnapshot(id, number);
    if (!template) return;
    const sets = new Map(this.listHoldouts().map(set => [set.id, set.name]));
    const scores = this.queryAll<Omit<VersionScore, 'setName'>>(
      'SELECT set_id AS setId, mode, model, at, correct, size FROM version_scores WHERE scheme_id=? AND number=? ORDER BY at DESC',
      [id, number]);
    return { template, scores: scores.map(r => ({ ...r, setName: sets.get(r.setId) ?? r.setId })) };
  }

  private addVersion(template: ProcessingScheme, reason: string) {
    this.trackExamples(template.rules.flatMap(r => r.examples ?? []));
    const count = template.rules.reduce((n, r) => n + (r.examples?.length ?? 0), 0);
    this.exec('INSERT INTO scheme_versions (scheme_id, number, at, reason, examples, snapshot) VALUES (?, ?, ?, ?, ?, ?)',
      [template.id, this.versionHead(template.id) + 1, template.updatedAt, reason, count, JSON.stringify(template)]);
  }

  saveScheme(input: Omit<ProcessingScheme, 'id' | 'createdAt' | 'updatedAt'>, previous?: ProcessingScheme, reason?: string): ProcessingScheme {
    this.db.run('BEGIN');
    let saved: ProcessingScheme;
    try {
      saved = this.writeScheme(input, previous, reason);
      this.db.run('COMMIT');
    } catch (e) {
      this.db.run('ROLLBACK');
      throw e;
    }
    this.saveSync();
    return saved;
  }

  private writeScheme(input: Omit<ProcessingScheme, 'id' | 'createdAt' | 'updatedAt'>, previous?: ProcessingScheme, reason?: string): ProcessingScheme {
    const now = new Date(Math.max(Date.now(), (Date.parse(previous?.updatedAt ?? '') || 0) + 1)).toISOString();
    const id = previous?.id ?? uid('sch');
    this.exec(
      `INSERT OR REPLACE INTO schemes (id, name, description, category, selected_fields_json, rules_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.name,
        input.description,
        input.category || '通用',
        JSON.stringify(input.selectedFields ?? []),
        JSON.stringify(input.rules ?? []),
        previous?.createdAt ?? now,
        now,
      ],
    );
    const saved = { ...input, id, createdAt: previous?.createdAt ?? now, updatedAt: now };
    if (!reason && previous) {
      const examples = (s: ProcessingScheme) => s.rules.flatMap(r => r.examples ?? []);
      const old = examples(previous);
      const next = examples(saved);
      if (next.length > old.length) reason = '加入示例';
      else if (next.length < old.length) reason = '移除示例';
      else if (JSON.stringify(old) !== JSON.stringify(next)) reason = '修改示例';
    }
    this.addVersion(saved, reason ?? (previous ? '编辑模板' : '新建模板'));
    return saved;
  }

  saveComparedScheme(input: ProcessingScheme, previous: ProcessingScheme | undefined, setId: string,
    change: { before: HoldoutRun; after: HoldoutRun; baselineRules: ProcessingScheme['rules'] } | { undo: HoldoutRun; replacement: HoldoutRun; rollback?: HoldoutRun }) {
    this.db.run('BEGIN');
    let saved: ProcessingScheme;
    try {
      // A preset's first batch creates a personal copy. Keep its pre-batch state too.
      if (!previous && 'before' in change) {
        previous = this.writeScheme({ ...input, rules: change.baselineRules }, undefined, '内置模板副本');
      }
      saved = this.writeScheme(input, previous, 'undo' in change ?
        (change.rollback ? '批量撤销负面示例' : '撤销示例') : '批量加入示例');
      if ('undo' in change) {
        const original = change.undo;
        const updated = change.replacement;
        this.exec('UPDATE holdout_runs SET report = ? WHERE set_id = ? AND report = ?',
          [JSON.stringify(updated), setId, JSON.stringify(original)]);
        if (this.db.getRowsModified() !== 1) throw new Error('回测记录已变化。');
        if (change.rollback) {
          this.appendRun(setId, change.rollback, saved);
        }
      } else {
        change.after.batch!.templateId = saved.id;
        this.appendRun(setId, change.before, previous!);
        this.appendRun(setId, change.after, saved);
      }
      this.db.run('COMMIT');
    } catch (e) {
      this.db.run('ROLLBACK');
      throw e;
    }
    this.saveSync();
    return saved;
  }

  private trackExamples(examples: RuleExample[]) {
    this.trackExposure(examples.flatMap(e => [e.sourceItemId, e.sourceId, e.text && sha256(canonical(e.text))]
      .filter((s): s is string => !!s)));
  }

  trackExposure(guards: string[]) {
    for (const key of new Set(guards)) {
      this.exec('INSERT OR IGNORE INTO validation_exclusions (fingerprint) VALUES (?)', [sha256(key)]);
    }
  }

  validationHistory() {
    const saved = this.queryOne<{ v: string }>("SELECT v FROM app_settings WHERE k='validation-history'")!;
    const history: { legacy: [string, string][]; repairs: [string, string][] } = JSON.parse(saved.v);
    const used = new Set(this.queryAll<{ fingerprint: string }>('SELECT fingerprint FROM validation_exclusions').map(r => r.fingerprint));
    return { ...history, used };
  }

  listHoldouts(): HoldoutInfo[] {
    return this.queryAll<{ info: string }>('SELECT info FROM holdouts ORDER BY rowid DESC')
      .map(row => JSON.parse(row.info));
  }

  holdoutGuards(): Set<string> {
    return new Set(this.queryAll<{ guards: string }>('SELECT guards FROM holdouts')
      .flatMap(row => JSON.parse(row.guards) as string[]));
  }

  addHoldout(info: HoldoutInfo, cases: FrozenCase[]): void {
    this.insertHoldout(info, cases);
    this.saveSync();
  }

  private insertHoldout(info: HoldoutInfo, cases: FrozenCase[]) {
    const guards = [...new Set(cases.flatMap(c => c.guards))];
    this.exec('INSERT INTO holdouts (id, info, cases_json, guards) VALUES (?, ?, ?, ?)',
      [info.id, JSON.stringify(info), JSON.stringify(cases), JSON.stringify(guards)]);
  }

  holdoutCases(id: string): FrozenCase[] {
    const row = this.queryOne<{ cases_json: string }>('SELECT cases_json FROM holdouts WHERE id = ?', [id]);
    return row ? JSON.parse(row.cases_json) : [];
  }

  holdoutRuns(id: string): HoldoutRun[] {
    return this.queryAll<{ report: string }>('SELECT report FROM holdout_runs WHERE set_id = ? ORDER BY rowid DESC', [id])
      .map(row => JSON.parse(row.report));
  }

  private appendRun(id: string, run: HoldoutRun, template: ProcessingScheme) {
    this.exec('INSERT INTO holdout_runs (set_id, report) VALUES (?, ?)', [id, JSON.stringify(run)]);
    const version = this.queryOne<{ number: number }>(
      'SELECT number FROM scheme_versions WHERE scheme_id=? AND at=? ORDER BY number DESC LIMIT 1',
      [template.id, template.updatedAt]);
    this.writeScore(id, run, template, version?.number);
  }

  private writeScore(id: string, run: HoldoutRun, template: ProcessingScheme, number?: number) {
    if (number) {
      this.exec(`INSERT OR REPLACE INTO version_scores (scheme_id, number, set_id, mode, model, at, correct, size)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [template.id, number, id, run.mode, run.model,
        run.at, run.correct, Object.keys(run.predictions).length]);
    }
    const review = number && this.versionReview(template.id, number);
    if (review && !review.published) return;
    const score: BestScore = {
      version: run.version, at: run.at, correct: run.correct, examples: run.examples,
      stage: run.baselineFor ? '加入前' : run.batch ? '加入后' : run.rollback ? '撤销后' : '独立回测',
    };
    // All runs for one immutable set have the same denominator. Keep the first winner on ties.
    this.exec(`INSERT INTO holdout_best (set_id, template_id, mode, model, correct, score, rules)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(set_id, template_id, mode, model) DO UPDATE SET
        correct = excluded.correct, score = excluded.score, rules = excluded.rules
      WHERE excluded.correct > holdout_best.correct`,
      [id, template.id, run.mode, run.model, run.correct, JSON.stringify(score), JSON.stringify(template.rules)]);
  }

  validationScores(id: string, setId: string): ValidationScore[] {
    return this.queryAll<{ score: string }>(
      'SELECT score FROM validation_scores WHERE scheme_id=? AND set_id=? ORDER BY base DESC', [id, setId])
      .map(row => JSON.parse(row.score));
  }

  lastRanking(id: string, setId: string, mode: string, model: string): VersionRanking | undefined {
    const row = this.queryOne<{ ranking: string }>(
      'SELECT ranking FROM version_rankings WHERE scheme_id=? AND set_id=? AND mode=? AND model=?', [id, setId, mode, model]);
    if (!row) return;
    const ranking: VersionRanking = JSON.parse(row.ranking);
    if (ranking.optimizedFrom) {
      const scores = this.queryAll<{ score: string }>(
        'SELECT score FROM validation_scores WHERE scheme_id=? AND base=? ORDER BY rowid', [id, ranking.optimizedTo ? ranking.optimizedTo - 1 : ranking.optimizedFrom]);
      if (scores.length) ranking.validation = scores.map(s => JSON.parse(s.score));
    }
    return ranking;
  }

  saveRanking(setId: string, entries: Array<{
    number: number; template: ProcessingScheme; runs: Array<{ set: HoldoutInfo; run: HoldoutRun }>;
  }>, mistakes: RankingMistake[], optimizedFrom?: number,
  validation: Omit<ValidationScore, 'at'>[] = [], questionScores = new Map<string, { before: number; after: number }>()) {
    const { template, runs } = entries[0];
    const { mode, model } = runs[0].run;
    const rows = entries.map(({ number, runs }) => {
      const bySet = Object.fromEntries(runs.map(({ set, run }) => [set.id, run.correct]));
      const rates = runs.map(({ set, run }) => run.correct / set.size);
      const minimum = Math.min(...rates);
      const spread = Number((Math.max(...rates) - minimum).toFixed(12));
      const correct = runs.reduce((sum, { run }) => sum + run.correct, 0);
      return { number, correct, rank: 0, bySet, minimum, spread };
    }).sort((a, b) => b.correct - a.correct || a.spread - b.spread || a.number - b.number);
    rows.forEach((row, i) => {
      row.rank = i && row.correct === rows[i - 1].correct ? rows[i - 1].rank : i + 1;
    });
    const ranking: VersionRanking = {
      repair: optimizedFrom ? this.versionReview(template.id, entries[1].number)?.repair : undefined,
      at: new Date().toISOString(), rows, mistakes, optimizedFrom,
      optimizedTo: optimizedFrom ? entries[1].number : undefined };
    this.db.run('BEGIN');
    try {
      for (const entry of entries) {
        for (const { set, run } of entry.runs) this.writeScore(set.id, run, entry.template, entry.number);
      }
      this.exec('INSERT OR REPLACE INTO version_rankings (scheme_id, set_id, mode, model, ranking) VALUES (?, ?, ?, ?, ?)',
        [template.id, setId, mode, model, JSON.stringify(ranking)]);
      if (validation.length) {
        ranking.validation = validation.map(s => ({ ...s, at: ranking.at }));
        const target = entries[1].number;
        const review = this.versionReview(template.id, target);
        if (!review) throw new Error('候选版审核记录不存在。');
        this.writeValidation(template.id, target, review, ranking.validation, questionScores);
      }
      this.db.run('COMMIT');
    } catch (e) {
      this.db.run('ROLLBACK');
      throw e;
    }
    this.saveSync();
    return ranking;
  }

  private writeValidation(id: string, target: number, review: ReleaseReview, scores: ValidationScore[],
    questionScores: Map<string, { before: number; after: number }>) {
    if (review.sets.length !== scores.length || !review.sets.every(key => scores.some(s => s.setId === key))) {
      throw new Error('独立验证成绩不完整。');
    }
    for (const score of scores) {
      this.exec('INSERT OR REPLACE INTO validation_scores (scheme_id, set_id, base, score) VALUES (?, ?, ?, ?)',
        [id, score.setId, target - 1, JSON.stringify(score)]);
    }
    review.before = scores.reduce((sum, s) => sum + s.before, 0);
    for (const question of review.critical ?? []) Object.assign(question, questionScores.get(question.key));
    review.correct = scores.reduce((sum, s) => sum + s.after, 0);
    review.size = scores.reduce((sum, s) => sum + s.size, 0);
    this.exec('UPDATE release_reviews SET review=? WHERE scheme_id=? AND number=?', [JSON.stringify(review), id, target]);
  }

  saveSupplement(set: HoldoutInfo, cases: FrozenCase[], target: number, review: ReleaseReview,
    scores: ValidationScore[], questionScores: Map<string, { before: number; after: number }>) {
    this.db.run('BEGIN');
    try {
      const previous = this.versionReview(set.templateId, target);
      const before = new Map(previous?.critical?.map(q => [q.key, q.samples ?? q.size]));
      this.insertHoldout(set, cases);
      this.writeValidation(set.templateId, target, review, scores, questionScores);
      if (previous && releaseIssue(previous)) this.trackSupplement(set, Date.now(), before, review);
      this.db.run('COMMIT');
    } catch (err) {
      this.db.run('ROLLBACK');
      throw err;
    }
    this.saveSync();
  }

  recordHoldout(id: string, report: HoldoutRun, template: ProcessingScheme): void {
    this.db.run('BEGIN');
    try {
      this.appendRun(id, report, template);
      this.db.run('COMMIT');
    } catch (e) {
      this.db.run('ROLLBACK');
      throw e;
    }
    this.saveSync();
  }

  bestVersion(setId: string, template: ProcessingScheme, engine: Pick<TestPlan, 'mode' | 'model'>) {
    const row = this.queryOne<{ score: string; rules: string; backup: string | null; restored_at: string | null }>(
      'SELECT score, rules, backup, restored_at FROM holdout_best WHERE set_id=? AND template_id=? AND mode=? AND model=?',
      [setId, template.id, engine.mode, engine.model]);
    if (!row) return;
    const current = row.rules === JSON.stringify(template.rules);
    const canUndo = current && !!row.backup && row.restored_at === template.updatedAt;
    return {
      info: { ...JSON.parse(row.score) as BestScore, current, canUndo },
      rules: JSON.parse(row.rules) as ProcessingScheme['rules'],
      backup: canUndo ? JSON.parse(row.backup!) as ProcessingScheme['rules'] : undefined,
    };
  }

  restoreRules(setId: string, template: ProcessingScheme, plan: TestPlan, rules: ProcessingScheme['rules'], undo: boolean) {
    this.db.run('BEGIN');
    let saved: ProcessingScheme;
    try {
      saved = this.writeScheme({ ...template, rules }, template, undo ? '撤销恢复' : '恢复最佳版本');
      this.exec('UPDATE holdout_best SET backup=?, restored_at=? WHERE set_id=? AND template_id=? AND mode=? AND model=?',
        [undo ? null : JSON.stringify(template.rules), undo ? null : saved.updatedAt, setId, template.id, plan.mode, plan.model]);
      if (this.db.getRowsModified() !== 1) throw new Error('最佳版本已变化。');
      this.db.run('COMMIT');
    } catch (e) {
      this.db.run('ROLLBACK');
      throw e;
    }
    this.saveSync();
    return saved;
  }

  deleteHoldout(id: string): void {
    this.trackExposure(this.holdoutCases(id).flatMap(c => c.guards));
    this.exec("DELETE FROM version_rankings WHERE instr(',' || set_id || ',', ',' || ? || ',') > 0", [id]);
    this.exec('DELETE FROM version_scores WHERE set_id=?', [id]);
    this.exec('DELETE FROM holdout_best WHERE set_id = ?', [id]);
    this.exec('DELETE FROM holdout_runs WHERE set_id = ?', [id]);
    this.exec('DELETE FROM validation_scores WHERE set_id=?', [id]);
    this.exec('DELETE FROM holdouts WHERE id = ?', [id]);
    this.saveSync();
  }

  lastBacktest(id: string): TestSummary | undefined {
    const row = this.queryOne<{ v: string }>('SELECT v FROM app_settings WHERE k = ?', ['backtest:' + id]);
    return row ? JSON.parse(row.v) : undefined;
  }

  saveBacktest(id: string, summary: TestSummary): void {
    this.exec('INSERT OR REPLACE INTO app_settings (k, v) VALUES (?, ?)', ['backtest:' + id, JSON.stringify(summary)]);
    this.saveSync();
  }

  deleteScheme(schemeId: string): void {
    this.exec('DELETE FROM app_settings WHERE k = ?', ['decline:' + schemeId]);
    this.exec('DELETE FROM app_settings WHERE k = ?', ['warning-samples:' + schemeId]);
    this.exec('DELETE FROM app_settings WHERE k = ?', ['warning:' + schemeId]);
    this.exec('DELETE FROM app_settings WHERE k = ?', ['backtest:' + schemeId]);
    this.exec('DELETE FROM release_reviews WHERE scheme_id=?', [schemeId]);
    this.exec('DELETE FROM validation_scores WHERE scheme_id=?', [schemeId]);
    this.exec('DELETE FROM version_rankings WHERE scheme_id=?', [schemeId]);
    this.exec('DELETE FROM version_scores WHERE scheme_id=?', [schemeId]);
    this.exec('DELETE FROM scheme_versions WHERE scheme_id=?', [schemeId]);
    this.exec('DELETE FROM holdout_best WHERE template_id = ?', [schemeId]);
    this.exec('DELETE FROM schemes WHERE id = ?', [schemeId]);
    this.saveSync();
  }
}
