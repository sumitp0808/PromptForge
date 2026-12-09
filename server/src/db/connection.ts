import mongoose from 'mongoose';

export async function connect(uri: string): Promise<void> {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
}

export async function ping(): Promise<boolean> {
  const { db, readyState } = mongoose.connection;
  if (!db || readyState !== mongoose.ConnectionStates.connected) return false;

  await db.command({ ping: 1 }, { timeoutMS: 5000 });
  return true;
}

export async function disconnect(): Promise<void> {
  await mongoose.disconnect();
}
