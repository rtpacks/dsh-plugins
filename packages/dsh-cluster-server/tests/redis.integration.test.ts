import { redisAvailable } from './helpers.ts';
import { redisBackend } from './backends.ts';
import { providerContract } from './provider-contract.ts';

providerContract('real Redis coordination and lifecycle', redisAvailable, redisBackend);
