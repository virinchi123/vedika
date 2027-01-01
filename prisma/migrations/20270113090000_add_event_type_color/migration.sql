-- The order decides which colour is the next free one.
CREATE TYPE "EventTypeColor" AS ENUM (
    'PINK',
    'DARK_TEAL',
    'LIGHT_BLUE',
    'DARK_RED',
    'OLIVE',
    'STEEL_BLUE',
    'ROYAL_BLUE',
    'DARK_PURPLE',
    'MAUVE',
    'GREEN',
    'ORANGE',
    'VIOLET'
);

-- Empty in the types of today, and in those that the previous backend version adds. The backend gives these a colour.
ALTER TABLE "EventType" ADD COLUMN "color" "EventTypeColor";
