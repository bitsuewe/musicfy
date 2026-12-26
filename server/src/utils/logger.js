// Production Logging Utility for Musicfy Backend

const timestamp = () => new Date().toISOString();

const safeMeta = (meta) => {
  if (meta === '' || meta === undefined || meta === null) return '';
  if (meta instanceof Error) return meta.stack || meta.message;
  try {
    return typeof meta === 'string' ? meta : JSON.stringify(meta);
  } catch {
    return String(meta);
  }
};

export const logger = {
  info: (msg, meta = '') => {
    console.log(`[${timestamp()}] [INFO] ${msg}`, safeMeta(meta));
  },
  warn: (msg, meta = '') => {
    console.warn(`[${timestamp()}] [WARN] ${msg}`, safeMeta(meta));
  },
  error: (msg, error = '') => {
    console.error(`[${timestamp()}] [ERROR] ${msg}`, safeMeta(error));
  },
  debug: (msg, meta = '') => {
    if (process.env.NODE_ENV === 'development') {
      console.log(`[${timestamp()}] [DEBUG] ${msg}`, safeMeta(meta));
    }
  }
};
