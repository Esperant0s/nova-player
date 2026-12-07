# Nova home cache

Makes skipping and scrubbing in movies and episodes close to instant. It runs on an always-on computer at home, such as a spare laptop, a NAS or a Raspberry Pi.

Without it, every seek on the TV starts a new request to the provider, which then has to redirect, check the account and start sending from the new spot. That often takes a few seconds. With the cache, the TV plays through the computer at home. The computer downloads the whole movie ahead of where you are watching, so a jump into any part it already has is answered from its disk in a fraction of a second.

- **What's fast:** anything that has already downloaded. Downloads usually run several times faster than the movie plays, so after a few minutes of watching most of it is there.
- **Far jumps:** a jump past what has downloaded moves the download to the new spot. That waits for the provider, usually a second or two. Before the TV seeks there, it asks the cache to fetch the first seconds at that spot. The TV shows that it's loading, and you can keep pressing keys meanwhile. Without this, the TV's player would freeze the whole app until the data arrived.
- **ffmpeg:** the cache uses `ffprobe` (part of ffmpeg) to find the exact spot in the file for a far jump. `install.sh` installs it. Without it the spot is estimated from the average bitrate, which is often off, so far jumps are slower.
- **One connection:** only one file downloads at a time, over one connection to your provider. Playing a live channel or leaving the player tells the cache to stop, so the account's connection is free again. If the TV stops asking for a minute, the cache stops on its own.
- **Disk:** downloaded files are kept for when you come back to them. When the cache reaches its limit (100 GB unless you change it), the files watched longest ago are deleted first.
- **Live TV** always plays straight from the provider.
- If the computer is off or can't be reached, the TV plays straight from the provider as before.

## Set it up

You need Linux with systemd (for example Ubuntu Server), Node.js 18 or newer, and ffmpeg (`install.sh` installs it if it's missing).

1. Give the computer a fixed address on your home network. In your router's settings this is usually called a DHCP reservation. Without it the address can change, and the TV loses the cache.
2. Copy this `cache` folder to the computer, for example to `~/nova-cache/app`:

   ```bash
   git clone https://github.com/Esperant0s/nova-player.git ~/nova-player
   cp -r ~/nova-player/cache ~/nova-cache/app
   ```

3. Install it as a service that starts with the computer. It asks for your password once:

   ```bash
   cd ~/nova-cache/app && ./install.sh
   ```

   It ends by printing the address to use on the TV. To let it use a different amount of disk, run `CACHE_GB=150 ./install.sh` instead.
4. On the TV, open **Settings → Home cache**, type that address (like `192.168.1.50`) and choose **Save**.

## Look after it

- See what it's doing: `journalctl -u nova-cache -f`
- Restart it: `sudo systemctl restart nova-cache`
- Update it: copy the new `cache` folder over the old one, then restart it.
- Empty the cache: `sudo systemctl stop nova-cache && rm -rf ~/nova-cache/data && sudo systemctl start nova-cache`

Any device on your home network can play through the cache. It only fetches video files from internet addresses, so it can't be used to reach other machines on your network.

## Test seeking with your provider

`seektest.js` plays a real movie through the cache, the way the TV does, and times short and long seeks forward and back. Put your provider login in a file only you can read:

```bash
mkdir -p ~/.config/nova && nano ~/.config/nova/provider.json && chmod 600 ~/.config/nova/provider.json
```

with this content (your own details):

```json
{"server": "http://your-provider:8080", "user": "your-username", "pass": "your-password"}
```

Then run `node ~/nova-cache/app/seektest.js`, or add a movie id at the end to test a particular movie. Your login is only sent to your provider. Nothing the test prints contains it. Don't watch anything on the account while it runs, because the test uses the account's connection.

## Settings

Set these in `/etc/systemd/system/nova-cache.service` (or by running `install.sh` again with them):

| Setting | Default | What it does |
|---|---|---|
| `PORT` | 8090 | Port the TV connects to |
| `CACHE_DIR` | `~/nova-cache/data` | Where downloaded files are kept |
| `CACHE_GB` | 100 | Disk space the cache may use |
| `IDLE_MS` | 60000 | Stop downloading after this many milliseconds without a request from the TV |
