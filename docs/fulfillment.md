# Packing and delivery rollout

Deploy the backend and frontend together with the new assignment flow disabled. Existing records do not need a bulk update. Internal order and customer notes stay private even before the new editor is enabled. Review any directions in those notes and enter only the shareable parts under driver instructions when arranging a trip.

## Saved couriers

Deploy both sides of the courier change together and refresh open admin tabs. Both fulfillment modes require a saved courier ID for a new booking or an unbooked courier handoff. Check **Admin → Couriers** for active providers. Admins can also add a provider while arranging a pickup.

With fulfillment enabled, choose **External courier** in **Arrange fulfillment**. Select a provider or leave **Decide later**. This choice is visible to the packer by name. It can change until booking. A packer change keeps the delivery plan. A return or cancellation clears it.

From **Orders**, use **Copy courier message** and the **WhatsApp** shortcut to contact the provider. Neither action confirms pickup. Once the provider agrees, use **Delivery options → Arrange pickup** during preparation or **Arrange pickup** once packed. Booking requires a saved destination. Handoff still requires completed packing and verified stock.

An early booking stays out of the pickup queue while packing continues. A packed order with an existing booking moves straight to handoff without a pickup alert. Reopening packing, editing the destination, changing items or adjusting charges requires booking review. Check the revised details with the courier and choose **Keep booking** before handoff, or cancel with the courier and then clear the booking.

An existing booking supplies the courier at handoff. To switch providers, confirm cancellation with the original provider and record it in the booking panel or when saving the new plan. If the booked provider was deactivated, review the arrangement and reactivate the provider or cancel the booking. Trips already out for delivery can still be received or returned.

Older bookings retain their recorded name through handoff. Historical names are never automatically linked to directory records.

## Enable

1. In Admin → Users, open each admin who personally delivers and check **Available for owner deliveries**. Leave worker access unchanged. A name in a delivery note does not assign a person.
2. Review packed orders with an unknown handler. Confirm existing courier arrangements with the courier before changing them.
3. Set the backend environment variable `FULFILLMENT_ENABLED=true` and restart all backend instances, including notification processes. Ensure old instances have drained before editing assignments. Reload open admin and worker tabs.
4. Check **Orders → Delivery needs attention**, **Courier pickup** and **To deliver** against the physical cartons. A company delivery without a named person needs an explicit choice. A legacy worker delivery with a missing driver field may inherit its published packer. An explicit null prevents that fallback.
5. Pilot one genuine owner collection with a worker packing. Verify the worker sees who will collect it, finishes packing with a receipt and picked slots, and loses the active task. Verify the admin records handoff only when the carton leaves and receipt only after the client receives it.

## Operations

- Changing the delivery plan preserves picks. Confirm a team transfer only after the carton physically changes hands.
- Manual preparation requires reviewing source slots and quantities. If they differ, resolve the reservations before confirming. A reservation alone never authorizes dispatch.
- Courier messages and alerts do not book pickups. Cancel or reconfirm existing bookings with the provider before recording the result in the website.
- When all goods come back, record their return before arranging another trip. Use the return task for discrepancies or returning items to slots.
- If an assignment affects stock, billing or the wrong person's access, set `FULFILLMENT_ENABLED=paused` and restart the backend. This blocks assignment edits and manual readiness changes while existing movement and return controls remain available. Verify physical custody and history before resuming. After new plans have been saved, avoid reverting to legacy writers or unsetting the flag.

## Local verification

Use a disposable replica set bound to loopback. The integration test drops the named test database. It accepts only the local test database name and runs when the flag is enabled at process startup.

```sh
FULFILLMENT_ENABLED=true \
FULFILLMENT_TEST_URI='mongodb://127.0.0.1:39877/megadie_fulfillment_test?replicaSet=fulfillmentTest' \
FULFILLMENT_FRONTEND=http://localhost:5174 \
node --test tests/fulfillment.integration.mjs
```

For the browser checks, start the frontend on localhost port 5174 with `VITE_API_BASE_URL=/api`. The test intercepts API calls and routes them to its own Express instance. Omit `FULFILLMENT_FRONTEND` for API checks alone.
