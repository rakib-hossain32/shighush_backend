/**
 * Operational API error. `message` is user-facing (Bengali) and safe to send
 * to the client; `code` is the stable machine-readable error code.
 * Stack traces are never serialised into responses (see errorHandler).
 */
export default class ApiError extends Error {
	public statusCode: number;
	public isOperational: boolean;
	public errors?: unknown;
	public code?: string;

	constructor(
		statusCode: number,
		message: string,
		errorsOrOperational: unknown = true,
		isOperational = true,
		code?: string,
	) {
		super(message);
		this.statusCode = statusCode;
		if (typeof errorsOrOperational === 'boolean') {
			this.isOperational = errorsOrOperational;
		} else {
			this.errors = errorsOrOperational;
			this.isOperational = isOperational;
		}
		this.code = code;
		Error.captureStackTrace(this, this.constructor);
	}
}
