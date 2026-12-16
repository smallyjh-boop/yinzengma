/** 统一错误类型，带可机器判别的 code，便于三端分别处理 */
export const ErrorCode = {
  BadRequest: 'BAD_REQUEST',
  UnsupportedImage: 'UNSUPPORTED_IMAGE',
  DecodeFailed: 'DECODE_FAILED',
  NoProvider: 'NO_PROVIDER',
  ProviderHttp: 'PROVIDER_HTTP',
  ProviderParse: 'PROVIDER_PARSE',
  ProviderTimeout: 'PROVIDER_TIMEOUT',
  RateLimited: 'RATE_LIMITED',
  /** 并发/队列已满：服务过载，调用方应退避重试或换实例 */
  Overloaded: 'OVERLOADED',
  SolveFailed: 'SOLVE_FAILED',
  LowConfidence: 'LOW_CONFIDENCE',
  Internal: 'INTERNAL',
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export class CaptchaError extends Error {
  code: ErrorCode;
  detail?: unknown;
  httpStatus: number;

  constructor(code: ErrorCode, message: string, detail?: unknown, httpStatus = 500) {
    super(message);
    this.name = 'CaptchaError';
    this.code = code;
    this.detail = detail;
    this.httpStatus = httpStatus;
  }

  toJSON(): { code: ErrorCode; message: string; detail?: unknown } {
    return { code: this.code, message: this.message, detail: this.detail };
  }
}

export function badRequest(msg: string, detail?: unknown): CaptchaError {
  return new CaptchaError(ErrorCode.BadRequest, msg, detail, 400);
}

export function decodeFailed(msg: string, detail?: unknown): CaptchaError {
  return new CaptchaError(ErrorCode.DecodeFailed, msg, detail, 422);
}

export function overloaded(msg: string, detail?: unknown): CaptchaError {
  return new CaptchaError(ErrorCode.Overloaded, msg, detail, 503);
}
