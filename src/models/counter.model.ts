import { Schema, model, Document, Types } from 'mongoose';

export interface ICounter extends Document {
	key: string;
	seq: number;
	lastModeratorId?: Types.ObjectId;
}

const counterSchema = new Schema<ICounter>(
	{
		key: { type: String, required: true, unique: true },
		seq: { type: Number, default: 0 },
		lastModeratorId: { type: Schema.Types.ObjectId, ref: 'User' },
	},
	{ timestamps: true }
);

const Counter = model<ICounter>('Counter', counterSchema);
export default Counter;

