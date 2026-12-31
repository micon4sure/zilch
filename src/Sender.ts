/**
 * Message sender abstraction, throttles message sending
 */
export default class Sender {
  wait: number = 0;
  callback: Function;

  constructor(callback: Function, private delayMs = 500) {
    this.callback = callback;
  }

  async send(message: string) {
    return new Promise((resolve, reject) => {
      setTimeout(async () => {
        try { resolve(await this.callback(message)); }
        catch (error) { reject(error); }
        finally { this.wait--; }
      }, this.delayMs * this.wait++);
    });
  }
}
