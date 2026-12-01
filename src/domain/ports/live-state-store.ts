import type { StreamAlertMessage } from "../entities/stream.js";

export interface LiveStreamStateEntry {
  streamId: string;
  deliveredTo: string[];
  alerts: StreamAlertMessage[];
}

export type LiveStreamState = Record<string, LiveStreamStateEntry>;

export interface LiveStateStorePort {
  load(): Promise<LiveStreamState>;
  save(state: LiveStreamState): Promise<void>;
}
