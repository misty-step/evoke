export class UsageError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'UsageError';
    this.details = details;
  }
}
