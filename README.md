# TTLock Guard for Homey Pro

See who opened your TTLock lock, how and when. Optionally, open it with a PIN from a Homey dashboard.

This is a community app. It is not made or endorsed by TTLock, and it is available as a test version in the Homey App Store.

<img src="widgets/keypad/preview-dark.png" alt="Lock keypad widget" width="260">

## What it does

- Shows whether the lock is locked, the last event, who caused it, when, the battery level and the signal.
- Opening always needs a PIN or your permission. The lock button is hidden unless you turn on **Show the lock button** in the device settings, and it only unlocks if you also allow unlocking without a PIN.
- Starts Flows when the lock becomes locked or unlocked, when it is opened, when access is denied, or when it raises an alert, for example because it failed to lock.
- Writes these events to the Homey Timeline, and also when the lock or its gateway goes offline.
- Opens the lock from the **Lock keypad** widget, only with a PIN and only if you create one.
- Locks from a Flow, and checks that the lock confirms it.
- Unlocks or keeps the lock unlocked from a Flow, only if you allow it in the device settings, or with a PIN.
- Checks in a Flow whether the lock is locked.

## What you need

- A Homey Pro with firmware 12.3.0 or newer.
- A TTLock lock with a TTLock gateway, such as the G2. Locks with built-in Wi-Fi should also work.
- An account in the TTLock phone app, with the lock already added.
- A free TTLock developer key (Client ID and Client Secret), explained below.

## 1. Get a Client ID and Client Secret

TTLock requires a key for every application that uses its cloud. The free Basic version is enough.

1. Open [euopen.ttlock.com](https://euopen.ttlock.com), choose **Register** and create a developer account. It is separate from your TTLock phone app account.
2. Log in, open [euopen.ttlock.com/manager](https://euopen.ttlock.com/manager) and choose **Create application**. Pick any name and logo, select **Web**, and describe it, for example: *Homey app to see my lock's battery and access records*.
3. Wait until its status is **Approved**. This can take from minutes to a few days.
4. Open the approved application and copy the `client_id`. Choose **View client_secret** and copy it too.

Keep the Client Secret private. Do not post it in issues or forum topics.

## 2. Install the app

Open the [test version in the Homey App Store](https://homey.app/a/com.gpm.ttlock/test/) and choose **Install**.

If you installed an earlier version from the source code, delete that app from Homey first. This also removes its devices, key and PINs from Homey, so you need to set them up again and select the lock again in your Flows. The lock itself does not change.

To install from the source code instead, you need a computer with [Node.js](https://nodejs.org) and Git:

```bash
npm install --global homey
homey login
git clone https://github.com/gpmachado/com.gpm.ttlock.git
cd com.gpm.ttlock
homey app install
```

If you have more than one Homey, choose one first with `homey select`.

## 3. Connect your lock

1. In Homey, open the settings of the **TTLock Guard** app, paste the Client ID and Client Secret and choose **Check and save**.
2. Add a new device, choose **TTLock Guard** and sign in with your **TTLock phone app** account, not the developer account.
3. Select everything you want to add. Locks and gateways are in the same list, so you can add them in one go.

To add more later, choose **Choose devices**: the app uses the account that is already connected. **Use another account** signs in with a different one. The account stays connected, also when you delete its devices, until you choose **Disconnect** in the app's settings.

## 4. Open with a PIN (optional)

1. In the app's settings, under **Open with a PIN**, choose **Keypad widget**, then enter your TTLock account and password and a new 6-digit PIN.
2. In the TTLock phone app, make sure **Remote Unlock** is on for the lock.
3. Add the **Lock keypad** widget to a Homey dashboard and choose the lock in the widget's settings.

After 5 wrong PINs the keypad is blocked for 15 minutes. **Remove this PIN** in the app's settings turns it off.

Openings from the keypad appear as *remotely through the gateway*, under the TTLock account that Homey uses. There is one keypad PIN for everyone. The Flow card below has its own PIN.

## 5. Control from Flows (optional)

| Card | Needs permission |
| --- | --- |
| When: The lock became locked | No |
| When: The lock became unlocked | No |
| And: The lock confirms it is locked | No |
| Then: Lock and check | No |
| Then: Stop keeping unlocked and lock | No |
| Then: Unlock with a PIN asked by phone | No, but it needs the Flow PIN |
| Then: Unlock (auto-lock as usual) | Yes |
| Then: Unlock and keep unlocked | Yes |
| Then: Set auto-lock to ... seconds (0 is off) | Yes |

To give permission, tick **I understand the risk: allow unlocking without a PIN** in the device settings. It is off by default: once on, anyone who can start or edit Flows on your Homey can open the door without a PIN. It also lets the lock button unlock, if you show it. **Remote Unlock** must also be on in the TTLock phone app.

### Ask for a PIN

1. In the app's settings, under **Open with a PIN**, choose **Flow card** and create a PIN. It can differ from the keypad's PIN.
2. In an Advanced Flow, add Homey's card **Send a push notification with reply** (under Mobile) and choose who gets the question.
3. Connect it to **Unlock with a PIN asked by phone** and put the **Reply** tag in its PIN field.

You then get a notification and type the PIN in it. An app cannot open its own screen from a Flow.

Do not type the PIN in the card itself: the Flow would open without asking, and anyone who can edit it would see the PIN. After 5 wrong PINs the card is blocked for 15 minutes. The keypad keeps working, because it counts its own attempts.

*The lock became unlocked* can miss an opening if the lock locks itself before Homey checks it. *The lock was opened* starts for every opening.

Homey's own cards *Locked*, *Unlocked*, *Lock* and *Unlock* only exist while the lock button is shown.

*Unlock and keep unlocked* uses TTLock's passage mode, and replaces a passage mode schedule made in the TTLock phone app. Not every lock supports it.

If a Flow cannot confirm that the door is locked, it gets an error and a notification is added to the Timeline.

## 6. Faster updates (optional)

By default the app only sees a lock that locks itself after 30 seconds as *Locked*, because it checks every 2 minutes. With a webhook, TTLock tells Homey when something happens and the app checks right away.

1. In the app's settings, copy the address under **Faster updates**. It is different for every Homey, so use your own and do not share it.
2. At [euopen.ttlock.com/manager](https://euopen.ttlock.com/manager), paste it in the callback URL field of your own application. There is one address per application, so it replaces an existing one.
3. Open the lock once. After a minute or so, reopen the app's settings: it should show *Last received*.

If the settings say *Not set up in this copy of the app*, you installed the app from its source code. Then first do this once:

1. Create a webhook at [tools.developer.homey.app/webhooks](https://tools.developer.homey.app/webhooks), of the type **Query Parameter**.
2. Copy `env.json.example` to `env.json`, fill in the webhook's ID and Secret, and install the app again. Do not share `env.json`.

The webhook only makes the app check, at most 30 times per hour for each lock. It cannot open the lock, and it is optional. While messages arrive, the regular checks slow down to every 15 minutes, which saves most of the API limit. If an event arrives without a message, they go back to the interval in the device settings.

TTLock's messages pass through Homey's webhook server and can contain the passcode that was used. The app does not store or log it.

## Good to know

- **Delay:** without a webhook, the app checks for events every 2 minutes, and TTLock itself can take a while to publish them. Expect a few minutes, not an instant alert.
- **State:** it is read after each event or command, and every 30 minutes. While the lock is unlocked it is read again sooner. Between two readings it can be out of date, so use the Flow condition when it matters. It shows *Unknown* when the lock does not answer.
- **Gateway:** adding it is optional and only shows whether it is online. The lock already reports a gateway that is offline. Homey also lists the lock's settings for the gateway; they do nothing there.
- **Signal:** closer to 0 is better. If it is weak and commands fail, move the gateway closer to the lock.
- **API limit:** the free key allows 30,000 calls per month. One lock checked every 2 minutes uses about 28,000. With more locks, set a longer interval in each device's settings. The app's settings show how many calls the app made this month.
- **Tested with:** one cabinet lock and a G2 gateway. Other TTLock locks use the same cloud API, but have only been simulated. Reports are welcome.

## Privacy and security

- Your TTLock password is used once to sign in and is not stored.
- The Client ID, Client Secret and access tokens are stored on your Homey. The app only connects to TTLock's cloud (`euapi.ttlock.com`).
- The PINs are stored only as salted hashes.
- Passcodes and card numbers returned by TTLock are discarded.
- Anyone who administers your Homey can change its apps, so do not rely on the PIN alone for very sensitive items.

## Problems

| Message | What to do |
| --- | --- |
| TTLock did not accept the Client ID or Client Secret | Check that the application is **Approved**, then copy both values again |
| TTLock did not accept the account or password | Use the TTLock phone app account, not the developer account |
| The TTLock gateway is offline | Check the gateway's power and Wi-Fi |
| Turn on Remote Unlock for this lock | Turn it on in the lock's settings in the TTLock phone app |
| The gateway or the lock is busy | Wait a moment and try again |

To follow the app's log on your computer, run this in the project folder:

```bash
npm run debug
```

## Development

```bash
npm test
homey app validate --level publish
```

`homey app run` removes the app from Homey when you stop it with Ctrl+C. Run `homey app install` afterwards to put it back.

## Credits and license

The [hass-ttlock](https://github.com/jbergler/hass-ttlock) project (MIT) was a reference for the TTLock cloud API, for the meaning of some event codes and for recognising passcodes sent as names.

The code is released under the [MIT License](LICENSE). TTLock and its logos belong to their owner and are not covered by that license.
