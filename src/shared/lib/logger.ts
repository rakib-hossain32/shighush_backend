import pino from 'pino';
import config from '@/shared/config/environment';

const logger = pino({
	level: config.logLevel,
	// Never write credentials/tokens to logs, even if an object carrying
	// them is passed to the logger by mistake.
	redact: {
		paths: [
			'req.headers.authorization',
			'req.headers["x-report-token"]',
			'headers.authorization',
			'headers["x-report-token"]',
			'password',
			'secretToken',
			'secretTokenHash',
			'token',
			'*.password',
			'*.secretToken',
			'*.secretTokenHash',
		],
		censor: '[redacted]',
	},
	transport: !config.isProduction && !config.isTest && !process.env.VERCEL
		? {
				target: 'pino-pretty',
				options: {
					colorize: true,
					translateTime: 'SYS:yyyy-mm-dd HH:MM:ss',
					ignore: 'pid,hostname',
				},
			}
		: undefined,
});

export default logger;
