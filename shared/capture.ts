export type Capture = { text: string; image?: string };

export function parseCapture(line: string): Capture {
  if (line.startsWith('text:')) {
    const bytes = Uint8Array.from(atob(line.slice(5)), ch => ch.charCodeAt(0));
    return { text: new TextDecoder().decode(bytes) };
  }
  if (line.startsWith('image:')) return { text: '', image: 'data:image/png;base64,' + line.slice(6) };
  throw new Error(line === 'empty' ? '未读到选中文字，请在原应用中复制后粘贴。' :
    line === 'large' ? '选区过大，请缩小范围后重试。' : '获取失败，请重新选择或手动粘贴。');
}
