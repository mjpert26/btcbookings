import "server-only";
import { cache } from "react";
import { getBookingByToken } from "@/server/booking/manage";

/**
 * The public view of a booking by manage token, loaded once per request: the root layout
 * (document language), the page metadata and the page itself share it.
 */
export const loadBookingView = cache((token: string) => getBookingByToken(token));
