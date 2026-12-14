# Performance evidence

Measured by `pnpm test:perf` on 2026-12-14T08:38:33.019Z with Node v26.13.1 on android/arm64.
These are local loopback measurements on the machine that ran the check; they are not claims about a specific phone model.

| Operation | mean | p50 | p95 | max | budget | result |
| --- | --- | --- | --- | --- | --- | --- |
| health | 4.7ms | 4.1ms | 8ms | 16ms | 100ms | PASS |
| list_files | 5.5ms | 4.8ms | 9.5ms | 18.3ms | 250ms | PASS |
| file_write | 8.2ms | 7.7ms | 14.9ms | 19.2ms | 200ms | PASS |
| file_read | 4.8ms | 4.6ms | 6.1ms | 16ms | 120ms | PASS |
| journal | 5.7ms | 5.2ms | 9.8ms | 13.1ms | 200ms | PASS |
| concurrent_20 | 126.6ms | 126.6ms | 126.6ms | 126.6ms | 1500ms | PASS |
| checkpoint | 38ms | 38ms | 38ms | 38ms | 2500ms | PASS |
| journal_verify | 8.1ms | 8.1ms | 8.1ms | 8.1ms | 2000ms | PASS |
| agent_run | 111.6ms | 111.6ms | 111.6ms | 111.6ms | 30000ms | PASS |

Result: **all budgets met**.

