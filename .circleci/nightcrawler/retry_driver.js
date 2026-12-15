const Crawler = require('lastcall-nightcrawler');

const RequestDriver = Crawler.drivers.request;

// Statuses that mean the server, or a proxy or load balancer in front of it,
// could not answer for a moment. They say nothing about the page itself, so
// the request is repeated after a pause. A 500 is an application error and is
// reported at once.
const TRANSIENT_STATUSES = [502, 503, 504];

/**
 * Request driver that repeats a request answered with 502, 503 or 504.
 *
 * The final response is the one that counts. The statuses of the attempts
 * that were repeated are collected as `retriedAfter`, so a page that
 * recovered can still be reported as a warning.
 */
class RetryDriver extends RequestDriver {
  constructor(config, {
    delays = [15000, 30000],
    log = console.log,
    wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  } = {}) {
    super(config);
    this.delays = delays;
    this.log = log;
    this.wait = wait;
  }

  async fetch(req) {
    const retriedAfter = [];
    for (let attempt = 0; ; attempt++) {
      const response = await super.fetch(req);
      if (!TRANSIENT_STATUSES.includes(response.statusCode) || attempt >= this.delays.length) {
        response.retriedAfter = retriedAfter;
        return response;
      }
      retriedAfter.push(response.statusCode);
      const delay = this.delays[attempt];
      this.log(`HTTP ${response.statusCode} for ${req.url}; repeating in ${delay / 1000}s (${attempt + 1}/${this.delays.length}).`);
      await this.wait(delay);
    }
  }

  collect(response) {
    return Object.assign(super.collect(response), {
      retriedAfter: response.retriedAfter || [],
    });
  }
}

RetryDriver.TRANSIENT_STATUSES = TRANSIENT_STATUSES;

module.exports = RetryDriver;
