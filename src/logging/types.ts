export type ClientLogLevel = 'warn' | 'error';

export interface ClientLogEntry {
    level: ClientLogLevel;
    event: string;
    message: string;
    device: string;
    timestamp: number;
    route?: string;
}

export type ConsoleLogHandler = (level: ClientLogLevel, event: string, message: string) => void;
