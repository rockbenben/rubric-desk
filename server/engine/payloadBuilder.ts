import type {
  AdapterMode,
  CloudFieldConfig,
  CloudPayloadPreview,
  ContentBlock,
  MaterialItem,
  ModelId,
  PiiRedactionConfig,
} from '../../shared/types.js';

export const canonical = (text: string) => applyLocalPiiRedaction(text, {
  maskPhone: true, maskEmail: true, maskIdCard: true,
}).text.normalize('NFKC').replace(/\s+/g, '').toLowerCase();

const PHONE_RE = /(?<!\d)(?:(?:\+?86[-\s]?)?1[3-9]\d{9})(?!\d)/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const ID_CARD_RE = /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g;

export function applyLocalPiiRedaction(
  text: string,
  cfg?: PiiRedactionConfig,
): {
  text: string;
  phoneCount: number;
  emailCount: number;
  idCardCount: number;
  totalMasked: number;
} {
  let out = text;
  let phoneCount = 0;
  let emailCount = 0;
  let idCardCount = 0;

  if (cfg?.maskIdCard) {
    out = out.replace(ID_CARD_RE, () => {
      idCardCount += 1;
      return '[已脱敏证件号]';
    });
  }
  if (cfg?.maskPhone) {
    out = out.replace(PHONE_RE, (m) => {
      phoneCount += 1;
      const digits = m.replace(/\D/g, '');
      const tail = digits.slice(-4);
      const head = digits.slice(0, 3);
      return `${head}****${tail}`;
    });
  }
  if (cfg?.maskEmail) {
    out = out.replace(EMAIL_RE, () => {
      emailCount += 1;
      return '[已脱敏邮箱]';
    });
  }

  return {
    text: out,
    phoneCount,
    emailCount,
    idCardCount,
    totalMasked: phoneCount + emailCount + idCardCount,
  };
}

export function buildCloudPayload(
  item: MaterialItem,
  config: CloudFieldConfig,
): {
  payloadText: string;
  input: string | ContentBlock[];
  sentFieldNames: string[];
  localOnlyFieldNames: string[];
  sentAttachments: Array<{ name: string; kind: string; mimeType: string; size: number }>;
  redactionSummary: {
    phoneCount: number;
    emailCount: number;
    idCardCount: number;
    totalMasked: number;
  };
} {
  const lines: string[] = [];
  const sentFieldNames: string[] = [];
  const localOnlyFieldNames: string[] = ['原始未改动快照 (raw_sources)', '本地来源路径 (sourcePath)'];

  if (config.includeTitle && item.title.trim()) {
    lines.push(`标题：${item.title.trim()}`);
    sentFieldNames.push('标题 (title)');
  } else {
    localOnlyFieldNames.push('标题 (title)');
  }

  const allFieldKeys = Object.keys(item.fields || {});
  const selectedSet = new Set(Array.isArray(config.selectedFields) ? config.selectedFields : []);

  for (const key of allFieldKeys) {
    const val = (item.fields[key] || '').trim();
    if (!val) continue;
    if (selectedSet.has(key)) {
      lines.push(`${key}：${val.slice(0, 600)}`);
      sentFieldNames.push(`字段:${key}`);
    } else {
      localOnlyFieldNames.push(`字段:${key}`);
    }
  }

  if (config.includePrimaryText && item.primaryText.trim()) {
    const rawMax = Number(config.maxTextChars);
    const maxChars = Math.max(200, Math.min(20000, Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 3000));
    lines.push(`正文内容：\n${item.primaryText.trim().slice(0, maxChars)}`);
    sentFieldNames.push('正文内容 (primaryText)');
  } else {
    localOnlyFieldNames.push('正文内容 (primaryText)');
  }

  const rawJoined = lines.join('\n').trim() || `标题：${item.title || item.id}`;
  const redacted = applyLocalPiiRedaction(rawJoined, config.piiRedaction);

  const blocks: ContentBlock[] = [{ type: 'text', text: redacted.text }];
  const sentAttachments: Array<{ name: string; kind: string; mimeType: string; size: number }> = [];
  const attachments = item.attachments || [];

  if (attachments.length > 0) {
    if (config.includeAttachments === true) {
      for (const att of attachments) {
        if (att.base64Data && (att.kind === 'image' || att.kind === 'pdf')) {
          blocks.push({
            type: att.kind === 'image' ? 'image' : 'document',
            data: att.base64Data,
            mime_type: att.mimeType,
          });
          sentAttachments.push({
            name: att.name,
            kind: att.kind,
            mimeType: att.mimeType,
            size: att.size,
          });
          sentFieldNames.push(`附件:${att.name}`);
        } else {
          localOnlyFieldNames.push(`附件:${att.name}`);
        }
      }
    } else {
      for (const att of attachments) {
        localOnlyFieldNames.push(`附件:${att.name}`);
      }
    }
  }

  const input: string | ContentBlock[] = blocks.length > 1 ? blocks : redacted.text;

  return {
    payloadText: redacted.text,
    input,
    sentFieldNames,
    localOnlyFieldNames,
    sentAttachments,
    redactionSummary: {
      phoneCount: redacted.phoneCount,
      emailCount: redacted.emailCount,
      idCardCount: redacted.idCardCount,
      totalMasked: redacted.totalMasked,
    },
  };
}

export function previewCloudPayload(params: {
  item: MaterialItem;
  config: CloudFieldConfig;
  model: ModelId;
  adapterMode: AdapterMode;
  questionCount: number;
}): CloudPayloadPreview {
  const built = buildCloudPayload(params.item, params.config);
  const attachmentTokens = built.sentAttachments.length * 320;
  const estimatedInputTokens = Math.max(
    60,
    Math.ceil(built.payloadText.length * 0.7 + params.questionCount * 55 + attachmentTokens),
  );
  return {
    itemId: params.item.id,
    itemTitle: params.item.title,
    model: params.model,
    adapterMode: params.adapterMode,
    sentFieldNames: built.sentFieldNames,
    localOnlyFieldNames: built.localOnlyFieldNames,
    sentAttachments: built.sentAttachments,
    redactionSummary: built.redactionSummary,
    payloadText: built.payloadText,
    estimatedInputTokens,
    questionCount: params.questionCount,
  };
}
