# @blog/config

Typed, validated environment config. The only code allowed to read `process.env`.

```ts
import { defineConfig, baseEnvSchema, httpServerEnvSchema } from '@blog/config';

const config = defineConfig(baseEnvSchema.extend(httpServerEnvSchema.shape));
```

Invalid variables throw `ConfigError`, which names them but never prints their values.
