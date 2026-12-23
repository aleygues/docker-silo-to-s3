# silodump-to-s3

This repo (and its built Docker image) should be used to backup Silo (MinIO) instances automatically and upload them to a remote location (using S3 API).

The image has been thought to be used on a Docker Swarm infrastructure (but should be easily adapted to a Docker Compose environment).

All stacks deployed **on the same node** presenting **labels** described bellow will be handled. Dump process runs every 15 minutes (cannot be customized yet).

Dumps are generated using `docker exec` with `mcli mirror` inside the Silo container, then streamed as `.tar.gz` archives — **no network connectivity required** between the dump container and the Silo containers. Only `/var/run/docker.sock` access is needed.

For each labeled Silo container, all its buckets (or only the ones listed in the `fr.aleygues.silodump.buckets` label) are archived as `.tar.gz` and uploaded to the remote S3 bucket as: `silodump_<prefix>_<yyyy-MM-dd_HH-mm-ss>/<bucket>.tar.gz` (object keys are kept as file paths inside the archive). Old dump archives are deleted on the remote bucket according to the retention.

## Deploy the stack

```yml
version: "3"

services:
    silodumptos3:
        image: ghcr.io/aleygues/docker-silo-to-s3:latest
        restart: always
        environment:
            - S3_API_KEY=
            - S3_API_SECRET=
            - S3_REGION=
            - S3_API_ENDPOINT=
            - S3_BUCKET_NAME=
        volumes:
            - /var/run/docker.sock:/var/run/docker.sock
        deploy:
            mode: global
            placement:
                constraints: [node.labels.silodump == true] # you may change this depending on your needs
```

## Update Silo services

```yml
version: '3'

services:
  silo:
    image: pgsty/silo:latest
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: # your Silo root user
      MINIO_ROOT_PASSWORD: # your Silo root password
    # -- starts labels example
    labels:
      - fr.aleygues.silodump
      - fr.aleygues.silodump.prefix= # prefix used to generate dumps
      - fr.aleygues.silodump.buckets= # optional, comma-separated list of buckets to backup (all buckets if empty)
      - fr.aleygues.silodump.frequency=daily # daily or hourly
      - fr.aleygues.silodump.daysRetention=7 # number of days the dumps should be kept
    # -- ends labels example
    deploy:
      placement:
        constraints: [node.labels.nodeId == 1] # this is an example
```

No `endpoint` label is needed: the dump is performed via `docker exec` using the `mcli` client inside the Silo container.

Silo credentials are read from the `fr.aleygues.silodump.accessKey` / `fr.aleygues.silodump.secretKey` labels if present, otherwise from the container environment (`MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD`, then `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY`). They are passed to `mcli` via the `MC_HOST_local` environment variable on each `docker exec` call.

## Check if it's working

You should wait for the next 15 minutes tick (HH:00, HH:15, ...), and the logs of the dump service, then check the generated dump archive (`silodump_<prefix>_<date>/<bucket>.tar.gz`) in the remote bucket.

## Good practices

Here are some good practices:
- check the dump integrity (does it contains all the objects you need to restart your silo?)
- do this verification regularly (every month for instance)
- train yourself to restart a silo from its generated backup
- document everything on a document (and this should be the main part of your DRP)

Enjoy!
