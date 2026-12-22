import { useEffect, useRef, useState } from 'react';
import { Keyboard, X } from 'lucide-react';
import { parseCapture, type Capture } from '../../shared/capture';

export function DesktopShortcuts({ onCapture }: { onCapture: (value: Capture) => void }) {
  const session = useRef<AbortController | null>(null);
  const [state, setState] = useState<'off' | 'starting' | 'ready'>('off');
  const [error, setError] = useState('');
  const latest = useRef(onCapture);
  latest.current = onCapture;

  const stop = () => {
    session.current?.abort();
    session.current = null;
    setState('off');
    setError('');
  };
  useEffect(() => {
    window.addEventListener('pagehide', stop);
    return () => {
      window.removeEventListener('pagehide', stop);
      session.current?.abort();
    };
  }, []);

  const start = async () => {
    const controller = new AbortController();
    session.current = controller;
    setState('starting');
    setError('');
    try {
      const response = await fetch('/api/desktop/shortcuts', {
        method: 'POST', headers: { 'X-Decision-Desk': 'shortcuts' }, signal: controller.signal,
      });
      if (!response.ok || !response.body) throw new Error('请在 Windows 本机用 localhost 或 127.0.0.1 打开。');
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) throw new Error('快捷键连接已断开，请重新开启。');
        buffer += value;
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const raw of lines) {
          const line = raw.trim();
          if (line === 'ready') {
            setState('ready');
          } else if (line.startsWith('failed:')) {
            throw new Error('无法注册 Ctrl + Alt + ' + line.slice(7) + '，请检查其他窗口或应用的快捷键。');
          } else if (line === 'unavailable') {
            throw new Error('无法启动 Windows 快捷键，请检查 .NET Framework 和系统应用权限。');
          } else if (line) {
            try {
              setError('');
              latest.current(parseCapture(line));
            } catch (e) { setError((e as Error).message); }
          }
        }
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        stop();
        setError((e as Error).message);
      }
    }
  };

  if (!navigator.userAgent.includes('Windows')) return null;
  return <aside className="shortcuts">
    <div className="desk-line">
      <span><Keyboard size={17}/>全局快捷键</span>
      {state === 'off' ? <button className="plain" onClick={start}>开启本次会话</button> :
        <button className="plain" onClick={stop}>{state === 'starting' ? '启动中，取消' : '关闭快捷键'}</button>}
    </div>
    <div className="key-guide">
      <span><kbd>Ctrl + Alt + J</kbd> 读取选中文字</span>
      <span><kbd>Ctrl + Alt + K</kbd> 框选截图</span>
      <span>{state === 'ready' ? '已启用 · Esc 取消截图' : '仅填入草稿，手动开始判断'}</span>
    </div>
    {error && <div role="alert" className="desk-line">{error}
      <button className="plain" aria-label="关闭提示" onClick={() => setError('')}><X size={15}/></button></div>}
  </aside>;
}
