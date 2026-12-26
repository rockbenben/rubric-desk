type ConfirmDialog = (message: string) => boolean | Promise<boolean>;
declare const window: { confirm: ConfirmDialog };

let pending = false;

export async function confirmAction(
  message: string,
  ask: ConfirmDialog = text => window.confirm(text),
): Promise<boolean> {
  if (pending) return false;
  pending = true;
  try {
    return (await ask(message)) === true;
  } catch {
    return false;
  } finally {
    pending = false;
  }
}
