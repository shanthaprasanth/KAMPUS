# KAMPUS

**Your Campus, One Platform.**

KAMPUS is a campus platform that brings everyday student and staff services into one place. It includes canteen pre-ordering, QR-based pickup, announcements, bus tracking, and student status.

## Features

- **Canteen:** Browse menu items, manage a cart, and place pre-orders.
- **QR pickup:** Receive a time-limited QR code after simulated payment. Staff can scan and redeem it once.
- **Order management:** Track orders, view order history, and cancel eligible orders.
- **Staff menu management:** Add and update menu items and stock.
- **Announcements:** Students can view announcements; staff and admins can publish them.
- **Bus tracking:** View simulated bus positions, routes, stops, and estimated arrival times.
- **Student status:** View attendance, fee status, and library books due.
- **Role-based access:** Separate student, staff, and admin permissions.

## Tech Stack

| Layer          | Technology                 |
| -------------- | -------------------------- |
| Frontend       | HTML, CSS, JavaScript      |
| Backend        | Node.js, Express           |
| Database       | SQLite with better-sqlite3 |
| Authentication | JWT and bcrypt             |
| QR codes       | qrcode                     |

## Screenshots

\<!-- Add screenshots in docs/screenshots/ and uncomment these when available. -->

\<!-- ![KAMPUS Dashboard]\(docs/screenshots/home.png) ![KAMPUS Canteen]\(docs/screenshots/canteen.png) -->

## Requirements

- Node.js 22 recommended
- npm
- Git
- A C/C++ build toolchain if a native dependency needs to compile locally

The project includes an `.nvmrc` file specifying Node.js 22.24.0.

## Getting Started

### 1. Clone the repository

```bash
git clone https://github.com/shanthaprasanth/KAMPUS.git
cd KAMPUS
```

### 2. Select Node.js

If you use [fnm](https://github.com/Schniz/fnm):

```bash
fnm install 22.24.0
fnm use 22.24.0
```

### 3. Install dependencies

```bash
npm install
```

### 4. Start KAMPUS

```bash
npm start
```

Open:

```text
http://localhost:3000
```

On the first start, the server automatically creates a local `.env` file with randomly generated JWT and QR secrets.

The default server port is `3000`. You can override it using the `PORT` environment variable.

## Demo Accounts

| Role    | Email                 | Password      |
| ------- | --------------------- | ------------- |
| Student | `student@college.edu` | `password123` |
| Staff   | `staff@college.edu`   | `password123` |
| Admin   | `admin@college.edu`   | `password123` |

These are demonstration credentials, not production accounts.

## API Documentation

Base URL:

```text
http://localhost:3000/api
```

Protected endpoints require a JWT access token in the Authorization header:

```text
Authorization: Bearer YOUR_TOKEN
```

### Health

| Method | Endpoint  | Authentication |
| ------ | --------- | -------------- |
| GET    | `/health` | Not required   |

Example:

```bash
curl http://localhost:3000/api/health
```

### Authentication

| Method | Endpoint         | Description        |
| ------ | ---------------- | ------------------ |
| POST   | `/auth/register` | Register a student |
| POST   | `/auth/login`    | Log in             |
| GET    | `/auth/me`       | Get current user   |

Login:

```bash
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{
    "email": "student@college.edu",
    "password": "password123"
  }'
```

Registration:

```bash
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Demo Student",
    "email": "newstudent@college.edu",
    "password": "securepassword"
  }'
```

Registration is open for student accounts only. The email must use `@college.edu`, and passwords must contain at least eight characters.

After login, copy the returned token and set it in your terminal:

```bash
export TOKEN="YOUR_JWT_TOKEN"
```

Get the current user:

```bash
curl http://localhost:3000/api/auth/me \
  -H "Authorization: Bearer $TOKEN"
```

### Canteen

| Method | Endpoint                     | Description                       |
| ------ | ---------------------------- | --------------------------------- |
| GET    | `/canteen/menu`              | View available menu items         |
| GET    | `/canteen/staff/menu`        | View all menu items (staff/admin) |
| POST   | `/canteen/staff/menu`        | Add a menu item (staff/admin)     |
| PATCH  | `/canteen/staff/menu/:id`    | Update a menu item (staff/admin)  |
| POST   | `/canteen/orders`            | Create an order                   |
| POST   | `/canteen/orders/:id/pay`    | Simulate payment                  |
| GET    | `/canteen/orders/:id/qr`     | Get pickup QR image               |
| GET    | `/canteen/orders/:id`        | Get order status                  |
| GET    | `/canteen/my/orders`         | List your orders                  |
| POST   | `/canteen/orders/:id/cancel` | Cancel an eligible order          |
| GET    | `/canteen/staff/orders`      | View staff order queue            |
| POST   | `/canteen/verify`            | Redeem a pickup QR (staff/admin)  |

Get the menu:

```bash
curl http://localhost:3000/api/canteen/menu \
  -H "Authorization: Bearer $TOKEN"
```

Create an order (replace `1` with an available menu item ID):

```bash
curl -X POST http://localhost:3000/api/canteen/orders \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "items": [
      {
        "menuItemId": 1,
        "qty": 2
      }
    ]
  }'
```

Pay for an order (replace `ORDER_ID` with the returned order ID):

```bash
curl -X POST http://localhost:3000/api/canteen/orders/ORDER_ID/pay \
  -H "Authorization: Bearer $TOKEN"
```

The payment endpoint is simulated. It does not process real money.

Get the QR image:

```bash
curl http://localhost:3000/api/canteen/orders/ORDER_ID/qr \
  -H "Authorization: Bearer $TOKEN"
```

The response contains a PNG data URL and its expiry time.

### Staff QR Verification

Use a staff or admin token for this endpoint. Replace `QR_TOKEN` with the token returned by the payment endpoint.

```bash
curl -X POST http://localhost:3000/api/canteen/verify \
  -H "Authorization: Bearer $STAFF_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "token": "QR_TOKEN"
  }'
```

A redeemed QR cannot be reused.

### Announcements

| Method | Endpoint         | Description                           |
| ------ | ---------------- | ------------------------------------- |
| GET    | `/announcements` | View announcements                    |
| POST   | `/announcements` | Publish an announcement (staff/admin) |

Get announcements:

```bash
curl http://localhost:3000/api/announcements \
  -H "Authorization: Bearer $TOKEN"
```

Publish an announcement:

```bash
curl -X POST http://localhost:3000/api/announcements \
  -H "Authorization: Bearer $STAFF_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Campus Update",
    "body": "Please check the latest campus announcement."
  }'
```

### Bus Tracking

| Method | Endpoint | Description                                |
| ------ | -------- | ------------------------------------------ |
| GET    | `/bus`   | Get bus positions, routes, stops, and ETAs |

```bash
curl http://localhost:3000/api/bus \
  -H "Authorization: Bearer $TOKEN"
```

Bus positions are simulated and are not connected to a real GPS service.

### Student Status

| Method | Endpoint          | Description                      |
| ------ | ----------------- | -------------------------------- |
| GET    | `/student/status` | Get the current student's status |

```bash
curl http://localhost:3000/api/student/status \
  -H "Authorization: Bearer $TOKEN"
```

## Project Structure

```text
KAMPUS/
├── public/
│   ├── shared/
│   │   ├── auth.js
│   │   └── style.css
│   ├── canteen/
│   ├── announcements/
│   ├── bus/
│   ├── student/
│   ├── index.html
│   └── login.html
├── server/
│   ├── middleware/
│   │   ├── auth.js
│   │   └── rateLimit.js
│   ├── routes/
│   │   ├── auth.js
│   │   ├── announcements.js
│   │   ├── bus.js
│   │   ├── canteen.js
│   │   └── student.js
│   ├── db.js
│   └── index.js
├── .nvmrc
├── package.json
└── README.md
```

## Configuration and Data

- `.env` is generated locally on first startup.
- `JWT_SECRET` signs authentication tokens.
- `QR_SECRET` signs pickup QR tokens.
- `PORT` controls the server port (default: `3000`).
- `CORS_ORIGIN` controls the allowed cross-origin frontend origin. Cross-origin access is disabled by default.
- SQLite data is stored locally and is not intended to be committed.

Keep `.env`, database files, and credentials out of Git.

## Important Notes

KAMPUS is a demonstration project, not a production-ready campus management system.

- Payments are simulated; no real transactions occur.
- Bus tracking uses simulated positions rather than live GPS.
- Authentication tokens expire after 12 hours.
- Unpaid orders reserve stock for 15 minutes.
- Paid pickup QR codes expire after 40 minutes.
- Pickup codes are single-use.
- The authentication rate limiter is in-memory.

## License

No license has been specified yet. All rights are reserved unless a license is added to this repository.
