import { buildApp } from "./app.js";
import { migrate, pool } from "./db.js";
import { closeOnSignal } from "./shutdown.js";

await migrate();
const app = await buildApp();
closeOnSignal(app, pool);
const port = Number(process.env.PORT ?? 8787);
await app.listen({ port, host: "0.0.0.0" });
