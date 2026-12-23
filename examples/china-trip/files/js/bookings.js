import { shortDate } from "./dates.js";
import { add, remove, trip, update } from "./store.js";
import { h, openForm, toast } from "./ui.js";

const KINDS = ["Flight", "Train", "Stay", "Ticket", "Car", "Other"];

function editBooking(booking) {
  openForm({
    title: booking ? "Edit booking" : "Add a booking",
    values: booking ?? { kind: "Other" },
    fields: [
      { name: "title", label: "What", required: true, maxLength: 120 },
      { name: "kind", label: "Kind", options: KINDS },
      { name: "date", label: "Date", type: "date", required: true },
      { name: "reference", label: "Reference", maxLength: 80, autocapitalize: "characters", autocomplete: "off" },
      { name: "notes", label: "Notes", type: "textarea", maxLength: 2000 },
    ],
    save: (values) => (booking ? update("bookings", booking, values) : add("bookings", values)),
    remove: booking && (() => remove("bookings", booking)),
  });
}

async function copy(reference) {
  try {
    await navigator.clipboard.writeText(reference);
    toast(`Copied ${reference}`);
  } catch {
    toast(`Could not copy. The reference is ${reference}`);
  }
}

export function bookingsView() {
  const list = [...trip.bookings].sort((a, b) => a.date.localeCompare(b.date));
  return h(
    "div",
    {},
    h("div", { class: "heading" }, h("h2", {}, "Bookings")),
    h("p", { class: "hint" }, "Only people who can edit the trip see this page. A copy is kept on this device for when there is no signal."),
    list.length
      ? h(
          "ul",
          { class: "rows" },
          list.map((booking) =>
            h(
              "li",
              { class: "booking" },
              h("p", { class: "booking-when" }, `${shortDate(booking.date)}, ${booking.kind.toLowerCase()}`),
              h("p", { class: "booking-title" }, booking.title),
              booking.notes && h("p", { class: "booking-notes" }, booking.notes),
              h(
                "div",
                { class: "actions" },
                booking.reference &&
                  h(
                    "button",
                    { class: "button reference", onclick: () => copy(booking.reference) },
                    `Copy ${booking.reference}`,
                  ),
                h("button", { class: "button", "data-key": `edit-${booking.id}`, ariaLabel: `Edit ${booking.title}`, onclick: () => editBooking(booking) }, "Edit"),
              ),
            ),
          ),
        )
      : h("p", { class: "empty" }, "No bookings yet. Add the first one so the reference is here at check-in."),
    h("button", { class: "button wide", "data-key": "add-booking", onclick: () => editBooking() }, "Add a booking"),
  );
}
