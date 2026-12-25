import { Router } from '../router';
import { register as admin } from './admin';
import { register as aiUsage } from './aiUsage';
import { register as alerting } from './alerting';
import { register as bootstrap } from './bootstrap';
import { register as cost } from './cost';
import { register as dashboards } from './dashboards';
import { register as health } from './health';
import { register as ingestion } from './ingestion';
import { register as inventory } from './inventory';
import { register as logInsights } from './logInsights';
import { register as logs } from './logs';
import { register as metrics } from './metrics';
import { register as organizations } from './organizations';
import { register as posture } from './posture';
import { register as rum } from './rum';
import { register as savedViews } from './savedViews';
import { register as serviceMap } from './serviceMap';
import { register as sites } from './sites';
import { register as synthetics } from './synthetics';
import { register as traces } from './traces';
import { register as webAnalytics } from './webAnalytics';

/** Every area's routes; each area lives in its own file. */
export function buildRouter(): Router {
  const router = new Router();
  for (const register of [
    bootstrap,
    logs,
    logInsights,
    webAnalytics,
    rum,
    traces,
    metrics,
    serviceMap,
    dashboards,
    alerting,
    synthetics,
    inventory,
    ingestion,
    cost,
    posture,
    savedViews,
    aiUsage,
    organizations,
    admin,
    sites,
    health,
  ]) {
    register(router);
  }
  return router;
}
