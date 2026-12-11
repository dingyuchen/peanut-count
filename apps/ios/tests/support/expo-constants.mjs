import app from '../../app.json' with { type: 'json' };
import resolveExpoConfig from '../../app.config.js';

export default {
  get expoConfig() {
    return resolveExpoConfig({ config: app.expo });
  },
};
