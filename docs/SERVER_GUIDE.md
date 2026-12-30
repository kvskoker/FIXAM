# Running FIXAM on a server

The `fixam` command manages a Docker installation of FIXAM: starting, updating
and backing it up. It needs Linux with systemd, Docker Compose 2.24 or newer,
Git, Python 3 and curl, and a FIXAM folder cloned with Git that already runs with
`docker compose up -d`.

## Install the command

In the FIXAM folder:

```bash
git pull
sudo bash bin/fixam install
fixam status
```

If `install` lists database changes that are not applied yet, run `fixam migrate`.

Run `fixam` as the user who owns the folder, or with `sudo`. With `sudo` it still
works as the owner, so no files end up owned by root.

## Everyday commands

| Command | What it does |
|---|---|
| `fixam status` | Shows whether everything is running, reachable and backed up |
| `fixam start`, `fixam stop` | Starts or stops the platform |
| `fixam restart` | Restarts the bot, API and website, and applies changes in `.env` |
| `fixam restart ai-engine` | Restarts one part |
| `fixam logs backend -f` | Follows the log of one part |
| `fixam update` | Gets the latest code and redeploys |
| `fixam migrate` | Applies waiting database changes only |
| `fixam admin list` | Shows administrators. Also `check-2fa`, `grant`, `reset-password` |

`fixam stop` leaves the AI engine running, because other apps on the server may
use it. `fixam stop all` stops that too. What you stop stays stopped after a
reboot; everything else starts by itself.

If the separate project website (the `fixam-website` service) is installed on the
same server, `fixam status` shows it too, and `website` works as a part:
`sudo fixam restart website`. It is only started or stopped when you name it.

## Updating

`fixam update` builds the new version while the old one keeps running, saves a
copy of the database when it has to change, applies new
`backend/db/migration_*.sql` files once each, and restarts only what changed. If
the build, a database change or the new version fails, it goes back to the
previous version. Database changes that were already applied stay.

It refuses to start when files in the folder were edited on the server. Keep your
own settings in `.env` and `docker-compose.prod.yml`, which Git does not track.

## Backups

A backup holds the database, uploaded files, `.env`, `docker-compose.prod.yml`
and, if mailcow is installed in `/opt/mailcow-dockerized`, its mail. Map data and
AI models are left out because they can be downloaded again.

```bash
sudo apt-get install -y restic
sudo fixam backup setup
sudo fixam backup
sudo fixam backup test
```

- **Every night** at about 02:30 a backup is stored on the server itself, in
  `/var/backups/fixam-restic`. Only what changed takes new space. It keeps 7
  daily, 4 weekly and 6 monthly ones.
- **Every week** a complete copy goes to a second place of your choice, if you
  set one up. It keeps the last 2, and removes older ones only after the new copy
  passed its check.
- `sudo fixam backup test` restores the latest backup into a separate test
  database and compares it with the live one. Add `offsite` to test the weekly
  copy. Do this now and then: a backup that was never restored is only a hope.

If you already have an `/etc/fixam/backup.env` that stores backups elsewhere,
`setup` brings the earlier ones over and leaves the originals alone.

> **Keep the password.** Backups are encrypted with `RESTIC_PASSWORD` from
> `/etc/fixam/backup.env`. Store it in a password manager. Without it, nobody can
> open them, including you.

### Where to keep the weekly copy

Nightly backups on the same server protect you from mistakes, not from losing the
server. Use a second place for anything that matters.

| Option | Choose it when | Keep in mind |
|---|---|---|
| [Only this server](#only-this-server) | You are trying FIXAM out | Losing the server loses everything |
| [Google Drive](#google-drive) | You have a small deployment and a Google account | Other files share the same storage limit |
| [S3 storage](#s3-storage) | You want a paid service that grows with you, or run your own | Usually paid per GB |
| [Another server over SFTP](#another-server-over-sftp) | You have a second server or rent storage space | You look after it yourself |
| [A mounted folder](#a-mounted-folder) | You have a network share or a second disk | A disk in the same machine is lost with it |

Because backups are encrypted before they leave, the storage provider cannot read
them. They still contain citizens' personal data, so check whether your data
protection rules allow storing it in that country.

If the server is lost completely, the weekly copy can be up to a week old. To copy
more often, run `sudo fixam backup weekly` from your own schedule.

You can change the place at any time by running the command for the new one.
Copies in the old place are not deleted.

#### Only this server

Nothing to do after `backup setup`.

#### Google Drive

FIXAM asks only for access to files it creates itself. You need your own Google
client:

1. In [Google Cloud Console](https://console.cloud.google.com/), make a project
   and enable the **Google Drive API**.
2. Under **Google Auth Platform > Audience**, choose **External**, then **Publish
   app**. While it is in "Testing", Google ends the sign-in after 7 days.
3. Under **Clients**, create a client of type **Desktop app** and download its
   JSON file to the server.

```bash
sudo apt-get install -y rclone
sudo fixam backup drive /path/to/credentials.json
sudo fixam backup
```

Open the link it shows on your computer and allow access. Your browser then shows
a page that cannot be opened; paste that page's address into the terminal. Copies
go into a folder called "FIXAM backups".

#### S3 storage

Works with services that offer the S3 protocol, such as Amazon S3, Backblaze B2,
Cloudflare R2 or Wasabi, and with your own S3 server. Make a private bucket and a
key that may only use that bucket. Add the key to `/etc/fixam/backup.env`:

```
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
```

```bash
sudo fixam backup offsite s3:https://HOST/BUCKET/fixam
sudo fixam backup
```

The key must be allowed to delete, or old copies cannot be removed.

#### Another server over SFTP

Give root on the FIXAM server a key that can sign in to the backup server without
a password, and sign in once to accept its identity:

```bash
sudo ssh-keygen -t ed25519
sudo ssh-copy-id USER@BACKUP-SERVER
sudo ssh USER@BACKUP-SERVER
```

```bash
sudo fixam backup offsite sftp:USER@BACKUP-SERVER:/home/USER/fixam
sudo fixam backup
```

Set another port in `/root/.ssh/config`.

#### A mounted folder

```bash
sudo fixam backup offsite /mnt/backup/fixam
sudo fixam backup
```

#### What has been tested

SFTP, a mounted folder and an S3-compatible server were each tested with backup
and restore. The Google Drive steps were tested with a stand-in for Google. The
commercial S3 services named above were not tested one by one.

## Restoring

Unpack the latest backup into an empty folder. Add `offsite` for the weekly copy:

```bash
sudo fixam backup extract /var/fixam-restore
```

It prints where the database, uploads and settings are. **The next steps replace
the live data.** Run them in the FIXAM folder, with the paths it printed:

```bash
docker compose stop backend frontend
docker compose exec -T postgres sh -c 'dropdb --force -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
sudo cat DATABASE | docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
sudo cp -a UPLOADS/. "$(docker volume inspect -f '{{.Mountpoint}}' app_uploads-data)/"
fixam start
```

`app_uploads-data` starts with the name of your FIXAM folder. `docker volume ls`
shows the exact name. Delete the unpacked folder afterwards: it holds personal
data and passwords.

### On a new server

1. Clone FIXAM, start it with a temporary `.env`, and install the command.
2. Put the password of your backups in place, then connect the storage:

   ```bash
   sudo install -d -m 700 /etc/fixam
   sudo nano /etc/fixam/backup.env      # one line: RESTIC_PASSWORD=...
   sudo chmod 600 /etc/fixam/backup.env
   sudo fixam backup setup
   ```

   Then run the `backup drive` or `backup offsite` command you used before.
3. Do not run a backup yet, or the empty platform is stored as the newest one.
   Unpack with `sudo fixam backup extract /var/fixam-restore offsite`.
4. Copy the unpacked `.env` over the temporary one, but keep the temporary
   `DB_USER`, `DB_NAME` and `DB_PASSWORD`, which the new database was made with.
5. Restore as above.
