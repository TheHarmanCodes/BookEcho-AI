import { BookCardProps } from "@/types";

import Link from "next/link";
import Image from "next/image";
import DeleteBookDialog from "@/components/DeleteBookDialog";

const BookCard = ({ bookId, title, author, slug, coverURL }: BookCardProps) => {
  return (
    <article className="relative group flex flex-col h-full">
      <div className="absolute top-2.5 right-2.5 z-10 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 transition-opacity">
        <DeleteBookDialog
          bookId={bookId}
          bookTitle={title}
          triggerVariant="icon"
        />
      </div>

      <Link href={`/books/${slug}`} className="flex flex-col h-full">
        <figure className="book-card">
          <div className="book-card-cover-wrapper">
            <Image
              src={coverURL}
              alt={title}
              fill
              className="book-card-cover"
              loading="lazy"
            />
          </div>
          <figcaption className="book-card-meta">
            <h3 className="book-card-title">{title}</h3>
            <p className="book-card-author">{author}</p>
          </figcaption>
        </figure>
      </Link>
    </article>
  );
};

export default BookCard;
