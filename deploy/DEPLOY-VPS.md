# Deploying THE KITCHEN on a Hostinger VPS (KVM 2)

This guide moves the app from Render to a Hostinger VPS running Ubuntu 24.04,
behind Nginx with a free HTTPS certificate. Copy each command block into the
VPS terminal. Lines that start with `#` are notes.

**Replace these everywhere:**
- `your-domain.com`: the client's domain
- `VPS_IP`: the VPS's IP address (shown in Hostinger's hPanel)

**Keep secret:** passwords, `SESSION_SECRET`, the VAPID private key, the database
URL and the SMTP password. Type them only into the server's `.env` file. Never
put them in chat, email or GitHub.

---

## 0. What you need first

- A Hostinger VPS (KVM 2), bought in the client's name, with **Ubuntu 24.04**
- A domain name
- The client's real menu, prices, photos, stock items and the kitchen's location
- An email account for password reset emails (for Gmail, an **App Password**)
- An SSH key on your laptop. To make one, open PowerShell on your laptop and run:
  ```powershell
  ssh-keygen -t ed25519
  ```
  Press Enter to accept the defaults. Your public key is in
  `C:\Users\<you>\.ssh\id_ed25519.pub`. Paste it into hPanel (VPS → Settings → SSH keys).

## 1. Point the domain at the VPS

At the domain's DNS settings, add two **A records**:

| Type | Name | Points to |
|---|---|---|
| A | @ | VPS_IP |
| A | www | VPS_IP |

DNS can take from a few minutes to a few hours to work.

## 2. First login and a safe user

From PowerShell on your laptop:
```powershell
ssh root@VPS_IP
```
On the server, create a user called `kitchen` and give it your SSH key:
```bash
adduser kitchen
usermod -aG sudo kitchen
mkdir -p /home/kitchen/.ssh
cp /root/.ssh/authorized_keys /home/kitchen/.ssh/
chown -R kitchen:kitchen /home/kitchen/.ssh
chmod 700 /home/kitchen/.ssh && chmod 600 /home/kitchen/.ssh/authorized_keys
```
Open a **second** PowerShell window and check you can log in as `kitchen`
before going on:
```powershell
ssh kitchen@VPS_IP
```

## 3. Turn off root and password logins

Still as root (in the first window):
```bash
sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
systemctl restart ssh
exit
```
From now on, always log in with `ssh kitchen@VPS_IP`.

## 4. Firewall, fail2ban and automatic security updates

```bash
sudo apt update && sudo apt -y upgrade
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full' 2>/dev/null || sudo ufw allow 80,443/tcp
sudo ufw --force enable
sudo apt -y install fail2ban unattended-upgrades
sudo dpkg-reconfigure -plow unattended-upgrades   # choose "Yes"
sudo timedatectl set-timezone Africa/Harare
```
Only ports 22 (SSH), 80 and 443 are open. The app's own port 3000 stays closed.

## 5. Install Node 22, PM2, Nginx, Certbot and the database tools

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt -y install nodejs git nginx certbot python3-certbot-nginx build-essential
sudo npm install -g pm2
node -v    # should print v22.x
```
Database client tools for backups. Neon runs PostgreSQL 17, so install version 17:
```bash
sudo apt -y install postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
sudo apt -y install postgresql-client-17
```
*Only if you choose to run the database on the VPS instead of Neon:*
```bash
sudo apt -y install postgresql-17
sudo -u postgres createuser --pwprompt kitchen      # type a strong database password
sudo -u postgres createdb -O kitchen thekitchen
# DATABASE_URL will be: postgresql://kitchen:THAT_PASSWORD@127.0.0.1:5432/thekitchen
```

## 6. Get the code and generate the secrets

```bash
cd ~
git clone https://github.com/Anesumaweni4/AI-Based-Intelligent-Food-and-Diet-Monitoring-Web-Application.git thekitchen
cd thekitchen
npm ci --omit=dev
mkdir -p logs
```
(If the repository is private, GitHub will ask you to sign in. Use a personal
access token, or copy the project up with `scp` instead.)

Generate the secrets. Copy each output into the `.env` file in the next step:
```bash
# SESSION_SECRET (run it again for REMINDER_CRON_SECRET)
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
# VAPID keys for phone reminders (publicKey and privateKey)
node -e "console.log(require('web-push').generateVAPIDKeys())"
```
Choose an `ADMIN_PASSWORD` of at least 16 characters, and a rider password of
at least 14 characters if you create the first rider from the settings.

## 7. Create the settings file

```bash
cp deploy/env.production.example .env
nano .env
```
Fill in every value. The important ones:
- `APP_BASE_URL=https://your-domain.com`
- `SESSION_SECRET`, `REMINDER_CRON_SECRET`, `ADMIN_PASSWORD`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`
- `DATABASE_URL` (Neon, or the local one from step 5)
- `KITCHEN_LAT`, `KITCHEN_LNG`, `DELIVERY_FEE`
- the `SMTP_` settings for password reset emails
- `PAYNOW_INTEGRATION_ID` and `PAYNOW_INTEGRATION_KEY` for EcoCash at checkout (leave empty to hide EcoCash)

Save with **Ctrl+O**, Enter, then **Ctrl+X**. Then protect the file:
```bash
chmod 600 .env
```

## 8. Nginx and HTTPS

```bash
sudo cp deploy/nginx-thekitchen.conf /etc/nginx/sites-available/thekitchen
sudo sed -i 's/your-domain.com/YOUR_REAL_DOMAIN/g' /etc/nginx/sites-available/thekitchen
sudo ln -s /etc/nginx/sites-available/thekitchen /etc/nginx/sites-enabled/thekitchen
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```
Get the free HTTPS certificate (the domain must already point at the VPS):
```bash
sudo certbot --nginx -d your-domain.com -d www.your-domain.com --redirect
```
Certbot renews it automatically. Check with `sudo certbot renew --dry-run`.

## 9. Start the app and keep it running

```bash
cd ~/thekitchen
pm2 start deploy/ecosystem.config.js
pm2 save
pm2 startup     # run the command it prints (starts with "sudo env PATH=...")
pm2 logs thekitchen --lines 30
```
The log should end with `Server running on http://localhost:3000`. If it stops
with an error about `SESSION_SECRET` or `APP_BASE_URL`, fix `.env` and run
`pm2 restart thekitchen`.

## 10. First checks on the real domain

1. Open `https://your-domain.com`. The padlock must show.
2. Admin: open `/admin-login.html` and sign in as `admin` with your `ADMIN_PASSWORD`.
3. Load the real menu, prices, photos, stock and the weekly menu. Add the kitchen
   staff and riders (Admin → Team & security).
4. Register a test student (the privacy box must be ticked), order for delivery,
   accept it in Kitchen Runner on a phone, track it, and deliver it with the code.
5. Turn on reminders on an Android phone, and on an iPhone after
   "Add to Home Screen". Check a reminder arrives.
6. Request a password reset and check the email arrives.
7. **Delete the test student and test orders** before the kitchen opens (the student
   can use "Close my account" on the Privacy page).

## 11. Daily backups

```bash
chmod +x ~/thekitchen/deploy/backup-db.sh
~/thekitchen/deploy/backup-db.sh          # test it once
crontab -e
```
Add this line at the bottom, then save:
```
30 2 * * * /home/kitchen/thekitchen/deploy/backup-db.sh >> /home/kitchen/backups/backup.log 2>&1
```
Backups are kept for 14 days in `~/backups`. Also copy them off the server
now and then, for example from PowerShell on your laptop:
```powershell
scp kitchen@VPS_IP:~/backups/*.sql.gz .
```
To restore a backup: `gunzip -c FILE.sql.gz | psql "$DATABASE_URL"`, into an empty database.

## 12. Updating the app later

```bash
cd ~/thekitchen
~/thekitchen/deploy/backup-db.sh
git pull
npm ci --omit=dev
pm2 restart thekitchen
pm2 logs thekitchen --lines 30
```

## 13. Go-live

- [ ] HTTPS works on `your-domain.com` and `www.your-domain.com`
- [ ] Admin password changed from any test value, and test accounts removed
- [ ] Real menu, prices, photos, stock, staff and riders loaded
- [ ] Ordering, delivery codes, live tracking, reminders and reset emails tested
- [ ] Backups running (check `~/backups/backup.log` the next day)
- [ ] Staff and riders trained
- [ ] Render service switched off (Render dashboard → service → Suspend)

## Troubleshooting

| Problem | What to check |
|---|---|
| Site shows "502 Bad Gateway" | The app isn't running: `pm2 status`, then `pm2 logs thekitchen` |
| Everyone gets locked out after wrong passwords | `TRUST_PROXY=loopback` must be in `.env`, then `pm2 restart thekitchen` |
| Location or reminders don't work | The site must be opened with `https://` |
| Students logged out after every restart | `SESSION_SECRET` is missing or changed in `.env` |
| Reset emails not sent | Check the `SMTP_` settings; for Gmail use an App Password, port 465 and `SMTP_SECURE=true` |
| Backup says "server version mismatch" | Install `postgresql-client-17` (step 5) |
