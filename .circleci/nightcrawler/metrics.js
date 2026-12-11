var metrics = require('lastcall-nightcrawler/dist/metrics');

function responseTime(responses, label, max) {
  // Base our averages on only responses that have a backendTime property.
  var responsesWithTime = responses.filter(function(response) {
    return response.hasOwnProperty('backendTime');
  });
  var totalTime = responsesWithTime.reduce(function(sum, response) {
    return sum + response.backendTime;
  }, 0);
  var avgTime = responsesWithTime.length > 0
    ? totalTime / responsesWithTime.length
    : 0;
  var level = avgTime <= max ? 0 : 2;
  return new metrics.Milliseconds(label, level, avgTime);
}

function serverErrors(responses, label, max) {
  var failed = responses.filter(function(response) {
    return response.statusCode > 499;
  });
  var level = failed.length > max ? 2 : 0;

  return new metrics.Number(label, level, failed.length);
}

// Requests that answered only after a 502, 503 or 504 was repeated. A warning,
// not a failure: the page works, the server was briefly unavailable.
function recovered(responses, label) {
  var count = responses.filter(function(response) {
    return response.statusCode < 500 && response.retriedAfter && response.retriedAfter.length > 0;
  }).length;
  return new metrics.Number(label, count > 0 ? 1 : 0, count);
}


module.exports = {
  responseTime: responseTime,
  serverErrors: serverErrors,
  recovered: recovered
}
