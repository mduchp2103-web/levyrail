export interface FakePostSeed {
  readonly id: number;
  readonly title?: string;
  readonly content?: string;
}

export interface FakeSiteSeed {
  readonly id: string;
  readonly username: string;
  readonly applicationPassword: string;
  readonly posts: readonly FakePostSeed[];
}

export interface WordPressFake {
  siteUrl(id: string): string;
  writeCount(id: string): number;
  dropNextWriteResponse(id: string): void;
  close(): Promise<void>;
}

export function startWordPressFake(options: {
  readonly sites: readonly FakeSiteSeed[];
  readonly now?: () => Date;
}): Promise<WordPressFake>;
