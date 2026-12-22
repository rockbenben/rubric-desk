import type { FrozenCase } from './engine/holdout.js';
import type { HoldoutInfo, HoldoutRun, TestSummary } from '../shared/backtest.js';
import type { QuickRecord } from '../shared/quick.js';
import fs from 'node:fs';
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
  RawSourceRecord,
  WorkspaceSummary,
} from '../shared/types.js';

export const DEFAULT_CLOUD_CONFIG: CloudFieldConfig = {
  includeTitle: true,
  includePrimaryText: true,
  selectedFields: [],
  maxTextChars: 3000,
};

export const DEFAULT_SETTINGS: AppSettings = {
  geminiApiKey: '',
  model: 'gemini-decision-2',
  adapterMode: 'mock',
  rpm: 120,
  tpm: 50000,
  rpd: 10000,
  concurrency: 2,
  lowConfidenceThreshold: 0.75,
  refinerMode: 'd2_only',
  refinerUrl: '',
  refinerApiKey: '',
  refinerModel: 'gemini-2.5-flash',
  refinerProviderLabel: '',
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
    this.dbPath = dbPath || path.resolve(process.cwd(), 'data', 'materialdesk.sqlite');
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
    this.saveSync();
  }

  private migrate(): void {
    this.db.run(`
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

      CREATE TABLE IF NOT EXISTS holdouts (
        id TEXT PRIMARY KEY, info TEXT NOT NULL, cases_json TEXT NOT NULL, guards TEXT NOT NULL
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
    rawSourceId: string,
    items: Array<{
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
    const now = new Date().toISOString();
    const id = uid('rev');
    this.exec(
      `INSERT OR REPLACE INTO human_reviews (id, workspace_id, item_id, rule_id, override_verdict, status, note, updated_at, automatic, result_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT id FROM decision_results WHERE item_id = ? AND rule_id = ?))`,
      [id, input.workspaceId, input.itemId, input.ruleId, input.overrideVerdict, input.status, input.note, now, input.automatic ? 1 : 0, input.itemId, input.ruleId],
    );
    this.saveSync();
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

  saveScheme(input: Omit<ProcessingScheme, 'id' | 'createdAt' | 'updatedAt'>, previous?: ProcessingScheme): ProcessingScheme {
    const saved = this.writeScheme(input, previous);
    this.saveSync();
    return saved;
  }

  private writeScheme(input: Omit<ProcessingScheme, 'id' | 'createdAt' | 'updatedAt'>, previous?: ProcessingScheme): ProcessingScheme {
    const now = new Date().toISOString();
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
    return { ...input, id, createdAt: previous?.createdAt ?? now, updatedAt: now };
  }

  saveComparedScheme(input: ProcessingScheme, previous: ProcessingScheme | undefined, setId: string,
    change: { before: HoldoutRun; after: HoldoutRun } | { undo: HoldoutRun; replacement: HoldoutRun; rollback?: HoldoutRun }) {
    this.db.run('BEGIN');
    let saved: ProcessingScheme;
    try {
      saved = this.writeScheme(input, previous);
      if ('undo' in change) {
        const original = change.undo;
        const updated = change.replacement;
        this.exec('UPDATE holdout_runs SET report = ? WHERE set_id = ? AND report = ?',
          [JSON.stringify(updated), setId, JSON.stringify(original)]);
        if (this.db.getRowsModified() !== 1) throw new Error('回测记录已变化。');
        if (change.rollback) {
          this.exec('INSERT INTO holdout_runs (set_id, report) VALUES (?, ?)', [setId, JSON.stringify(change.rollback)]);
        }
      } else {
        change.after.batch!.templateId = saved.id;
        for (const run of [change.before, change.after]) {
          this.exec('INSERT INTO holdout_runs (set_id, report) VALUES (?, ?)', [setId, JSON.stringify(run)]);
        }
      }
      this.db.run('COMMIT');
    } catch (e) {
      this.db.run('ROLLBACK');
      throw e;
    }
    this.saveSync();
    return saved;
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
    const guards = [...new Set(cases.flatMap(c => c.guards))];
    this.exec('INSERT INTO holdouts (id, info, cases_json, guards) VALUES (?, ?, ?, ?)',
      [info.id, JSON.stringify(info), JSON.stringify(cases), JSON.stringify(guards)]);
    this.saveSync();
  }

  holdoutCases(id: string): FrozenCase[] {
    const row = this.queryOne<{ cases_json: string }>('SELECT cases_json FROM holdouts WHERE id = ?', [id]);
    return row ? JSON.parse(row.cases_json) : [];
  }

  holdoutRuns(id: string): HoldoutRun[] {
    return this.queryAll<{ report: string }>('SELECT report FROM holdout_runs WHERE set_id = ? ORDER BY rowid DESC', [id])
      .map(row => JSON.parse(row.report));
  }

  recordHoldout(id: string, report: HoldoutRun): void {
    this.exec('INSERT INTO holdout_runs (set_id, report) VALUES (?, ?)', [id, JSON.stringify(report)]);
    this.saveSync();
  }

  deleteHoldout(id: string): void {
    this.exec('DELETE FROM holdout_runs WHERE set_id = ?', [id]);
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
    this.exec('DELETE FROM app_settings WHERE k = ?', ['backtest:' + schemeId]);
    this.exec('DELETE FROM schemes WHERE id = ?', [schemeId]);
    this.saveSync();
  }
}
