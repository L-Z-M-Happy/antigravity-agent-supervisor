// SQLite can return an extended result code (e.g. SQLITE_BUSY_SNAPSHOT).
export function isDatabaseBusy(error: unknown): boolean {
  const primary = Number((error as {errcode?:number} | null)?.errcode) & 0xff;
  return primary === 5 || primary === 6; // SQLITE_BUSY or SQLITE_LOCKED
}

// The host shows stderr verbatim, including the entire minified source line
// for uncaught exceptions. Keep startup failures short and off MCP stdout.
export function startOrExit<T>(component: string, start: () => T): T {
  try {
    return start();
  } catch (error) {
    const {code, errcode} = (error ?? {}) as NodeJS.ErrnoException & {errcode?:number};
    const detail = Number.isInteger(errcode) ? `SQLite ${errcode}` :
      code && /^[A-Z0-9_]{1,48}$/.test(code) ? code : '';
    const help = isDatabaseBusy(error)
      ? '监管器数据库仍被占用。请等待其他窗口完成操作后重载插件和通知服务，请勿删除数据库。'
      : errcode !== undefined
        ? '无法初始化监管器数据库。请保留数据，检查数据目录权限和磁盘空间。'
        : '请检查插件安装文件和数据目录的读写权限。';
    console.error(`[agent-supervisor] ${component}启动失败${detail ? '（' + detail + '）' : ''}。${help}`);
    process.exit(1);
  }
}
