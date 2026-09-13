export default class ApiError extends Error {
	public statusCode: number;
	public isOperational: boolean;
	public errors?: any;

	constructor(
		statusCode: number,
		message: string,
		errorsOrOperational: any = true,
		isOperational = true
	) {
		super(message);
		this.statusCode = statusCode;
		if (typeof errorsOrOperational === 'boolean') {
			this.isOperational = errorsOrOperational;
		} else {
			this.errors = errorsOrOperational;
			this.isOperational = isOperational;
		}
		Error.captureStackTrace(this, this.constructor);
	}
}

