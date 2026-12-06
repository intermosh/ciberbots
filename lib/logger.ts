/** Logger simple con niveles y contexto por bot (estilo rioplatense en los mensajes). */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
  child(tag: string): Logger;
}

export function createLogger(min: LogLevel = 'info'): Logger {
  const write = (lvl: LogLevel, tag: string, msg: string) => {
    if (ORDER[lvl] < ORDER[min]) return;
    const line = `${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)}${tag ? ` [${tag}]` : ''} ${msg}`;
    if (lvl === 'error') console.error(line);
    else if (lvl === 'warn') console.warn(line);
    else console.log(line);
  };
  const mk = (tag: string): Logger => ({
    debug: (m) => write('debug', tag, m),
    info: (m) => write('info', tag, m),
    warn: (m) => write('warn', tag, m),
    error: (m) => write('error', tag, m),
    child: (t) => mk(tag ? `${tag} ${t}` : t),
  });
  return mk('');
}
