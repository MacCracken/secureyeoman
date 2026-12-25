# Pre-Training from Scratch Guide

Pre-training is meant to train small language models on your own texts from scratch, without a base model.

> **Not available yet.** Neither server can start a pre-training job.
>
> - The gateway, which the released binaries and the published container image contain, does not offer the routes (`404`). It accepts the section `training.pretraining` in its configuration file, but nothing reads it.
> - `sy-core` answers `501` to creating a job and to everything about the corpus. The routes that show and change stored jobs work, but there are no jobs.
>
> To adapt an existing model to your texts, see [Training & ML](training-ml.md) (LoRA/QLoRA fine-tuning).

## API Reference

| Method | Path | `sy-core` |
|--------|------|-----------|
| GET | `/api/v1/training/pretrain/jobs` | List jobs (`?status=`) |
| POST | `/api/v1/training/pretrain/jobs` | `501` |
| GET | `/api/v1/training/pretrain/jobs/:id` | Get a job |
| POST | `/api/v1/training/pretrain/jobs/:id/cancel` | Cancel a job |
| DELETE | `/api/v1/training/pretrain/jobs/:id` | Delete a job |
| POST | `/api/v1/training/pretrain/jobs/:id/progress` | Report the progress of a job |
| GET | `/api/v1/training/pretrain/corpus` | `501` |
| GET | `/api/v1/training/pretrain/corpus/stats` | `501` |
| POST | `/api/v1/training/pretrain/corpus/validate` | `501` |

The status of a job is one of `pending`, `validating`, `tokenizing`, `training`, `complete`, `failed` and `cancelled`.
