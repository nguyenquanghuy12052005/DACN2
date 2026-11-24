'use strict';

const scenarios = {
  Normal: {},
  Flash_Crowd: {},
  Pure_L7_DDoS: {},
  Mixed_Traffic: {},
};
const GENERATOR_VERSION = 'traffic-behavior.v5';

function parseOptions(args) {
  const [scenario, ...flags] = args;
  if (!Object.hasOwn(scenarios, scenario)) throw Error('Choose Normal, Flash_Crowd, Pure_L7_DDoS or Mixed_Traffic');
  const options = { scenario, seconds: 20, seed: 1, engine: 'mixed' };
  const seen = new Set();
  for (const flag of flags) {
    if(flag === '--holdout') {
      if(seen.has('holdout')) throw Error('Duplicate --holdout');
      seen.add('holdout');options.holdout=true;continue;
    }
    if (flag.startsWith('--engine=')) {
      if(seen.has('engine') || !['chrome','node','mixed'].includes(flag.slice(9))) throw Error('Use --engine=chrome|node|mixed');
      seen.add('engine');options.engine=flag.slice(9);continue;
    }
    const match = /^--(seconds|rps|seed)=(\d+)$/.exec(flag);
    if (!match || seen.has(match[1])) throw Error('Use unique --seconds=N --rps=N --seed=N');
    seen.add(match[1]);
    options[match[1]] = Number(match[2]);
  }
  if (!Number.isSafeInteger(options.seconds) || options.seconds < 5 || options.seconds > 300) throw Error('Duration must be 5..300 seconds');
  if (options.rps !== undefined && (!Number.isSafeInteger(options.rps) || options.rps < 1 || options.rps > 20)) throw Error('RPS must be 1..20');
  if (!Number.isSafeInteger(options.seed) || options.seed < 1 || options.seed > 2147483647) throw Error('Seed must be 1..2147483647');
  const rng = seededRandom(options.seed);
  const population = 3 + Math.floor(rng() * 2);
  const bot = scenario === 'Pure_L7_DDoS' ? population : scenario === 'Mixed_Traffic' ? population - 2 : 0;
  const rps = scenario === 'Normal' ? 2 + Math.floor(rng() * 4) : 8 + Math.floor(rng() * 9);
  return { ...options, rps: options.rps ?? rps, human: population - bot, bot };
}

function clientPlans(options) {
  const rng = seededRandom(options.seed);
  // Skip the population and rate draws already consumed in parseOptions.
  rng();
  rng();
  const profiles = [];
  const draw = (low, high) => low + rng() * (high - low);
  const population = options.human + options.bot;
  for (let index = 0; index < population; index++) {
    const mixedNodeHuman = options.scenario === 'Mixed_Traffic' && options.seed % 2 === 0;
    const human = mixedNodeHuman ? index === 0 || index === population - 1 : index < options.human;
    const role = human ? 'human' : 'bot';
    const node = index === population - 1;
    // Consume the same draws for every role so nuisance settings stay paired.
    const botBehavior = ['poll', 'cache_bust', 'crawl'][Math.floor(rng() * 3)];
    profiles.push({
      role, engine: options.engine === 'mixed' ? (node ? 'node' : 'chrome') : options.engine,
      id: 'client-' + index,
      behavior: role === 'human' ? 'registration_journey' : botBehavior,
      // Cached browsers and asset-fetching crawlers both occur across sessions.
      fetch_assets: rng() < .65, query_probability: draw(.1, .5),
      ua_override_probability: draw(0, .15),
      dwell_ms: options.scenario === 'Normal' ? draw(1800, 4500) : draw(300, 1400),
      repeat_probability: draw(.65, .95), pause_ms: draw(30, 250),
    });
  }
  return profiles;
}

function nextAction(client, courseIds, rng) {
  const assets = ['/lab/assets/app.css', '/lab/assets/app.js', '/lab/assets/icon.svg'];
  let route, registration = false, journeyEnd = false;
  if (client.behavior === 'registration_journey') {
    if (!client.journey?.length) {
      const course = courseIds[Math.floor(rng() * courseIds.length)];
      const detail = '/courses/' + course;
      client.journey = ['/lab/page', ...(client.fetch_assets ? assets : []), '/courses', detail];
      if (rng() < .7) client.journey.push(detail + '/registrations');
    }
    route = client.journey.shift();
    registration = route.endsWith('/registrations');
    journeyEnd = client.journey.length === 0;
    if (route === '/courses' && rng() < client.query_probability) route += '?view=available';
  } else {
    client.target ??= '/courses/' + courseIds[Math.floor(rng() * courseIds.length)];
    if (client.behavior === 'crawl') {
      const routes = ['/lab/page', ...assets, '/courses', ...courseIds.map(id => '/courses/' + id)];
      route = rng() < client.repeat_probability && client.last_route ? client.last_route : routes[Math.floor(rng() * routes.length)];
    } else {
      route = rng() < client.repeat_probability ? client.target : '/courses';
    }
    if (client.behavior === 'cache_bust') route += '?nonce=' + Math.floor(rng() * 1000000000);
  }
  client.last_route = route;
  client.journey_end = journeyEnd;
  return { route, registration, spoof: rng() < client.ua_override_probability };
}

function nextDelay(client, rng) {
  if (client.behavior === 'registration_journey') {
    return Math.round((client.journey_end ? client.dwell_ms : 20 + rng() * 100) * (.7 + rng() * .6));
  }
  return Math.round(client.pause_ms * (.5 + rng()));
}

function scenarioOrder(seed) {
  const order = Object.keys(scenarios);
  const rng = seededRandom(seed);
  for (let i = order.length - 1; i > 0; i--) {
    const other = Math.floor(rng() * (i + 1));
    [order[i], order[other]] = [order[other], order[i]];
  }
  return order;
}

function validateSession(lock, report, snapshot) {
  if (!/^\d+$/.test(lock.sessionId) || report.sessionId !== lock.sessionId ||
      snapshot.sessionId !== lock.sessionId || report.database !== 'dacn2_test' ||
      snapshot.database !== 'dacn2_test' || report.persistent !== false ||
      report.trafficLab !== true || report.cleanup === true || !report.readyAt) {
    throw Error('Start an active runner with --test-db --traffic-lab; main DB is refused');
  }
}

function seededRandom(seed) {
  let state = seed;
  // Mix nearby CLI seeds before sampling population/rates.
  for (let i = 0; i < 10; i++) state = state * 16807 % 2147483647;
  return () => {
    state = state * 16807 % 2147483647;
    return (state - 1) / 2147483646;
  };
}

module.exports = { scenarios, parseOptions, validateSession, seededRandom, clientPlans, nextAction, nextDelay, scenarioOrder, GENERATOR_VERSION };
