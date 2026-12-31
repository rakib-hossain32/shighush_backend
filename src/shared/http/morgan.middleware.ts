import morgan from 'morgan';
import logger from '@/shared/lib/logger';

/**
 * Request logging with redaction and correlation: request id, method,
 * URL *path* only (never the query string, which may carry tokens),
 * status and duration. No headers are logged.
 */
const morganMiddleware = morgan(
	(tokens, req, res) => {
		const path = (req.url || '').split('?')[0];
		return [
			(req as { id?: string }).id ?? '-',
			tokens.method(req, res),
			path,
			tokens.status(req, res),
			tokens.res(req, res, 'content-length'),
			'-',
			tokens['response-time'](req, res),
			'ms',
		].join(' ');
	},
	{
		stream: {
			write: (message: string) => logger.info(message.trim()),
		},
	},
);

export default morganMiddleware;
